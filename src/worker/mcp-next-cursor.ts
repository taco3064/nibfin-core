// The cursor of `next_steps`: one client-held cursor carries what a later part goes on
// with (the repositories still to check, the usage read under way, the checked
// repositories whose manual Issues are still to be read and whether everything before was
// clean). The Worker keeps nothing; a cursor is checked field by field.
import { isStage } from "./queue.ts";
import { WorkerError } from "./http.ts";
import { repository } from "./repo-name.ts";
import { cursorFields, cursorOf, isAfter, isTime } from "./tool-cursor.ts";
import {
  emptyTally,
  maxKeys,
  repeatIssues,
  type Signals,
  type Tally,
  usageWindow,
} from "./mcp-next-usage.ts";

/** The most repositories one call or cursor holds. */
export const maxTargets = 100;
/**
 * The longest cursor: 100 names of up to 140 characters, split between the two lists of
 * repositories, and the usage tallies of up to `maxKeys` stage-and-role keys.
 */
const maxNextCursor = 26 * 1024;

export interface Continuation {
  remaining: string[];
  clean: boolean;
  signals?: Signals;
  /** The checked repositories whose manual Issues are still to be read. */
  manual: string[];
}

const badCursor = () => new WorkerError(
  422,
  "CURSOR_INVALID",
  "The cursor is not one of this tool: send `next_cursor` as it came, without `repos`",
);

const isCount = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function namesOf(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > maxTargets) {
    throw badCursor();
  }
  try {
    return value.map((name) => repository(String(name)));
  } catch {
    throw badCursor();
  }
}

function tallyOf(value: unknown): Tally {
  if (!isRecord(value) || !isRecord(value.stages) || !isRecord(value.lists)) {
    throw badCursor();
  }
  const { stages, lists, retryTokens, gap } = value;
  if (!isCount(retryTokens) || typeof gap !== "boolean") {
    throw badCursor();
  }
  const tally = emptyTally();
  for (const [stage, item] of Object.entries(stages)) {
    if (
      !isStage(stage) || !isRecord(item) || !isCount(item.tokens) ||
      !isCount(item.runs) || !isCount(item.retries)
    ) {
      throw badCursor();
    }
    tally.stages[stage] = { tokens: item.tokens, runs: item.runs, retries: item.retries };
  }
  const keys = Object.entries(lists);
  if (keys.length > maxKeys) {
    throw badCursor();
  }
  for (const [key, item] of keys) {
    const [stage, role, ...more] = key.split("/");
    if (
      !isStage(stage) || !role || more.length > 0 || !isRecord(item) ||
      !Array.isArray(item.issues) || item.issues.length > repeatIssues ||
      !item.issues.every(isCount) || !isCount(item.retries)
    ) {
      throw badCursor();
    }
    tally.lists[key] = { issues: item.issues, retries: item.retries };
  }
  tally.retryTokens = retryTokens;
  tally.gap = gap;
  return tally;
}

/** What the cursor `value` holds, checked field by field. */
export function continuationOf(value: string): Continuation {
  const fields = cursorFields(value, maxNextCursor);
  if (fields === undefined || typeof fields.clean !== "boolean") {
    throw badCursor();
  }
  const remaining = namesOf(fields.remaining);
  // Required: read as empty, the repositories checked before would be left out.
  const manual = namesOf(fields.manual);
  if (remaining.length + manual.length > maxTargets) {
    throw badCursor();
  }
  if (fields.signals === undefined) {
    return { remaining, clean: fields.clean, manual };
  }
  const found = fields.signals;
  if (!isRecord(found) || typeof found.repo !== "string") {
    throw badCursor();
  }
  const { since, until, after, created, number } = found;
  if (
    !isTime(since) || !isTime(until) || !isAfter(after) ||
    !(created === null || isTime(created)) || !isCount(number)
  ) {
    throw badCursor();
  }
  const [repo] = namesOf([found.repo]);
  const length = Date.parse(until) - Date.parse(since);
  if (!(length > 0 && length <= usageWindow)) {
    throw badCursor();
  }
  const signals = {
    repo,
    since,
    until,
    from: { after, created, number },
    tally: tallyOf(found.tally),
  };
  return { remaining, clean: fields.clean, signals, manual };
}

/** The cursor that carries `continuation`; its position is written flat. */
export function cursorFor(
  { remaining, clean, signals, manual }: Continuation,
): string {
  const lists = { remaining, clean, manual };
  if (signals === undefined) {
    return cursorOf(lists);
  }
  const { repo, since, until, from, tally } = signals;
  return cursorOf({ ...lists, signals: { repo, since, until, ...from, tally } });
}
