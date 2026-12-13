// Which of the 24-hour job records the stations view answers (Proposal R14.22): the
// counts of all of them, the newest of any result, and a page of those that match the
// filters. Pure functions over the records `/status` shows the user; nothing is stored.
import { fnv1a } from "./fnv.ts";
import { WorkerError } from "./http.ts";
import { outcomeOf } from "./job-outcome.ts";
import type { Finished } from "./views.ts";

const pageSize = 50;
const recentSize = 20;

/** What the caller chooses records by; those given must all hold. */
export interface RecordFilters {
  /** `OWNER/REPO`, matched without case. */
  repo?: string;
  jobStage?: string;
  /** `success`, `failed` (any failure), `ISSUE_CLOSED` or one exact code. */
  result?: string;
}

/** The place in the order of records that the last record of a page holds. */
export interface RecordCursor {
  endedAt: number;
  hash: string;
  /** How many records of this end time and hash the pages so far have given. */
  given: number;
}

export function parseRecordCursor(cursor: string): RecordCursor {
  const match = /^(\d{1,16})\.([0-9a-f]{1,8})\.([1-9]\d{0,9})$/.exec(cursor);
  if (match === null) {
    const message = "The cursor is not one of this view: send `next` as it came, " +
      "with the same filters as the call that answered it";
    throw new WorkerError(422, "CURSOR_INVALID", message);
  }
  return { endedAt: Number(match[1]), hash: match[2], given: Number(match[3]) };
}

/** How many of the records succeeded, failed and stopped at a closed Issue. */
export function summaryOf(records: readonly Finished[]) {
  const summary = { success: 0, failed: 0, ISSUE_CLOSED: 0 };
  const names =
    { succeeded: "success", failed: "failed", stopped: "ISSUE_CLOSED" } as const;
  for (const { result } of records) {
    summary[names[outcomeOf(result)]] += 1;
  }
  return summary;
}

interface Placed {
  record: Finished;
  endedAt: number;
  hash: string;
}

/**
 * Negative when `a` comes before `b`: the newer end first. Records that ended together
 * are told apart by a hash of what `/status` says of them, as it gives no job id.
 */
const compare = (
  a: { endedAt: number; hash: string },
  b: { endedAt: number; hash: string },
) => b.endedAt - a.endedAt || a.hash.localeCompare(b.hash);

/** The records in the order the pages follow; identical ones keep their order. */
function ordered(records: readonly Finished[]): Placed[] {
  return records.map((record) => {
    const { repo, issue, sha, stage, host, startedAt, endedAt, result } = record;
    const hash =
      fnv1a(JSON.stringify([repo, issue, sha, stage, host, startedAt, result]));
    return { record, endedAt, hash };
  }).sort(compare);
}

/** The newest records of any result. */
export const recentOf = (records: readonly Finished[]) =>
  ordered(records).slice(0, recentSize).map(({ record }) => record);

/** Whether `record` is one the filters ask for; without any, one not successful. */
function matches(record: Finished, { repo, jobStage, result }: RecordFilters) {
  if (repo === undefined && jobStage === undefined && result === undefined) {
    return record.result !== "success";
  }
  return (
    (repo === undefined || record.repo.toLowerCase() === repo.toLowerCase()) &&
    (jobStage === undefined || record.stage === jobStage) &&
    (result === undefined || (result === "failed"
      ? outcomeOf(record.result) === "failed"
      : record.result === result))
  );
}

/**
 * The page of matching records after `cursor`, how many match in all, and the cursor of
 * the next page when more follow. A cursor names a place in time rather than an offset,
 * so the pages stay right while new records arrive and old ones expire.
 */
export function recordPage(
  records: readonly Finished[],
  filters: RecordFilters,
  cursor?: RecordCursor,
): { records: Finished[]; recordsTotal: number; next?: string } {
  const matching = ordered(records.filter((record) => matches(record, filters)));
  let skipped = 0;
  const rest = matching.filter((item) => {
    if (cursor === undefined) {
      return true;
    }
    const order = compare(item, cursor);
    if (order === 0 && skipped < cursor.given) {
      skipped += 1;
      return false;
    }
    return order >= 0;
  });
  const page = rest.slice(0, pageSize);
  const answer = {
    records: page.map(({ record }) => record),
    recordsTotal: matching.length,
  };
  if (rest.length <= pageSize) {
    return answer;
  }
  const last = page[pageSize - 1];
  const given = matching.slice(0, matching.indexOf(last) + 1)
    .filter((item) => compare(item, last) === 0).length;
  return { ...answer, next: `${last.endedAt}.${last.hash}.${given}` };
}
