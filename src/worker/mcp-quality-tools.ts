// The read-only MCP tools for reviewing how automated work went over a period (Proposal
// R14.3): the review method (`quality_guide`) and one Issue's text (`issue_read`) of
// R14.30, and the period metrics of R14.31 (`quality_metrics`). They read GitHub live
// with the user's token and store nothing (R2.12).
import { WorkerError } from "./http.ts";
import { issueRead } from "./issue-read.ts";
import {
  type Arguments,
  inputs,
  org,
  type Tool,
  type ToolContext,
  toolResult,
} from "./mcp-tools.ts";
import { viewResult } from "./mcp-view-tools.ts";
import { qualityGuide } from "./quality-guide.ts";
import { type Position, readQuality } from "./quality-read.ts";
import {
  add,
  type Block,
  blockOf,
  cursorCapped,
  dayIndexes,
  emptyTally,
  eventsCapped,
  hasCutEvents,
  maxQualityCursor,
  note,
  qualityCursor,
  qualityFields,
  type Spans,
  spansOf,
  type Tally,
  tallyOf,
} from "./quality-tally.ts";
import { repository } from "./repo-name.ts";
import { counted, OutOfRoom } from "./subrequests.ts";
import { isAfter, isTime } from "./tool-cursor.ts";
import {
  listingCapped,
  noRoom,
  projectInScope,
  repoInScope,
  scoped,
} from "./tool-scope.ts";
import type { OpError } from "./view-errors.ts";
import { type Period, zonedPeriod } from "./zoned-days.ts";

/** The most calendar days of one period. */
const maxDays = 7;

interface Scope {
  org: string;
  project?: string;
  repo?: string;
}

type QualityArguments = Omit<Arguments, "from" | "to"> & {
  from?: string;
  to?: string;
  time_zone?: string;
};

const invalid = (message: string) => new WorkerError(400, "INVALID_ARGUMENT", message);

const badCursor = () => new WorkerError(
  422,
  "CURSOR_INVALID",
  "The cursor is not one of this call: send `next_cursor` as it came, with the same " +
    "scope and period as the call that answered it, or without them",
);

/** What a cursor holds: the call it goes on, where, and what was read before. */
interface Resumed {
  scope: Partial<Scope> & { org: string };
  period: Period;
  position: Position;
  tally: Tally;
}

const optionalText = (value: unknown): value is string | undefined =>
  value === undefined || typeof value === "string";

function resumedFrom(cursor: string, now: number): Resumed {
  const fields = qualityFields(cursor) ?? {};
  const {
    org: account, project, repo, from, to, time_zone: zone, id, after, created, number,
  } = fields;
  if (
    typeof account !== "string" ||
    !optionalText(project) ||
    !optionalText(repo) ||
    (project === undefined) === (repo === undefined) ||
    !isTime(from) ||
    !isTime(to) ||
    typeof zone !== "string" ||
    !Number.isSafeInteger(id) ||
    !isAfter(after) ||
    !(created === null || isTime(created)) ||
    !Number.isSafeInteger(number)
  ) {
    throw badCursor();
  }
  let period: Period;
  try {
    period = zonedPeriod({ from, to, time_zone: zone }, now, maxDays);
  } catch {
    throw badCursor();
  }
  const { dates, previousDates } = spansOf(period);
  const tally = tallyOf(fields, dates.length + previousDates.length);
  if (tally === undefined) {
    throw badCursor();
  }
  return {
    tally,
    scope: { org: account, project, repo },
    period,
    position: {
      repo: id as number,
      after,
      created,
      number: number as number,
    },
  };
}

/** The call a cursor goes on, once the arguments given with it name the same. */
function resumedCall(args: QualityArguments, now: number): Resumed {
  const resumed = resumedFrom(args.cursor!, now);
  const { scope, period } = resumed;
  const same = (given: string | undefined, held: string | undefined) =>
    given === undefined || given.toLowerCase() === held?.toLowerCase();
  const asked = zonedPeriod({
    from: args.from ?? new Date(period.from).toISOString(),
    to: args.to ?? new Date(period.to).toISOString(),
    time_zone: args.time_zone ?? period.zone,
  }, now, maxDays);
  if (
    !same(args.repo === undefined ? undefined : repository(args.repo), scope.repo) ||
    !same(args.project, scope.project) ||
    !same(args.org, scope.org) ||
    asked.from !== period.from ||
    asked.to !== period.to ||
    asked.zone !== period.zone
  ) {
    throw badCursor();
  }
  return resumed;
}

function lineOf(label: string, block: Block): string {
  const shown = (value: number | null) => value === null ? "n/a" : String(value);
  const { numerator, denominator, value } = block.pending_share;
  const codes = block.incomplete?.map(({ code }) => code).join(", ");
  return `${label}: delivered ${block.delivered}, median lead time ` +
    `${shown(block.lead_time_median_hours)} h, pending share ` +
    `${numerator}/${denominator} (${shown(value)}), median pending time ` +
    `${shown(block.pending_median_hours)} h, reopens ${block.reopens}` +
    `${codes === undefined ? "" : `; incomplete: ${codes}`}`;
}

/** The repositories the arguments or the cursor name, and how the answer names them. */
async function scopeOf(
  context: ToolContext,
  token: string,
  asked: Partial<Scope>,
) {
  if (asked.repo === undefined) {
    const { installation, project, repos, capped } =
      await projectInScope(context, token, asked.project!, asked.org);
    const scope: Scope = { org: installation.account.login, project: project.id };
    return { scope, repos, capped };
  }
  const { installation, name, repo, capped } =
    await repoInScope(context, token, asked.repo, asked.org);
  const scope: Scope = { org: installation.account.login, repo: name };
  return { scope, repos: repo === undefined ? [] : [repo], capped };
}

async function qualityMetrics(
  context: ToolContext,
  token: string,
  args: QualityArguments,
): Promise<object> {
  const { repo, project, cursor } = args;
  if (repo !== undefined && project !== undefined) {
    throw invalid("Give `project` or `repo`, not both");
  }
  if (repo === undefined && project === undefined && cursor === undefined) {
    throw invalid("Give `project` or `repo`");
  }
  const now = context.deps.now();
  const resumed = cursor === undefined ? undefined : resumedCall(args, now);
  const period = resumed?.period ?? zonedPeriod(args, now, maxDays);
  const spans = spansOf(period);
  const { from, to, zone } = period;

  const { scope, repos, capped } =
    await scopeOf(context, token, resumed?.scope ?? args);
  const read = await readQuality(
    counted(context.deps, context.count), token, context.count, repos,
    new Date(spans.previousFrom).toISOString(), resumed?.position);

  const tally = resumed?.tally ?? emptyTally();
  if (capped) {
    note(tally, listingCapped);
  }
  read.problems.forEach((problem) => note(tally, problem));
  read.issues.forEach((issue) => add(tally, spans, issue));

  const iso = (at: number) => new Date(at).toISOString();
  const head = { from: iso(from), to: iso(to), time_zone: zone, scope };
  const closed = read.issues
    .filter(({ closedAt }) =>
      closedAt !== undefined && closedAt >= from && closedAt <= to)
    .sort((a, b) => a.closedAt! - b.closedAt!)
    .map(({ repo, number, title, url, closedAt, delivered }) =>
      ({ repo, number, title, url, closed_at: iso(closedAt!), delivered }));
  const next = read.next === undefined
    ? undefined
    : qualityCursor({
        ...scope,
        from: head.from,
        to: head.to,
        time_zone: zone,
        id: read.next.repo,
        after: read.next.after,
        created: read.next.created,
        number: read.next.number,
      }, tally);
  if (next !== undefined && next.length <= maxQualityCursor) {
    const finished = repos.filter((repo) => repo.id < read.next!.repo).length;
    const stopped = [
      ...read.problems,
      ...tally.codes.values(),
      ...(hasCutEvents(tally) ? [eventsCapped] : []),
    ];
    return progressPart(head, tally, spans, {
      repos: { finished, total: repos.length },
      // A problem both found now and carried is named once.
      stopped: [...new Map(stopped.map((problem) => [problem.code, problem])).values()],
      closed,
      next_cursor: next,
    });
  }
  const names = scope.project === undefined
    ? undefined
    : new Set([
        ...[...repos].sort((a, b) => a.id - b.id).map(({ fullName }) => fullName),
        ...tally.repos.keys(),
      ]);
  // A cursor over its cap ends the read with what it has.
  return lastPart(
    head, tally, spans, next === undefined ? [] : [cursorCapped], closed, names);
}

interface Head {
  from: string;
  to: string;
  time_zone: string;
  scope: Scope;
}

/** A part the read goes on from: only how far it got. */
function progressPart(
  head: Head,
  tally: Tally,
  spans: Spans,
  { repos, stopped, closed, next_cursor }: {
    repos: { finished: number; total: number };
    stopped: OpError[];
    closed: object[];
    next_cursor: string;
  },
) {
  const delivered = {
    period: blockOf(tally, dayIndexes(spans)).delivered,
    previous: blockOf(tally, dayIndexes(spans, true)).delivered,
  };
  const data = {
    ...head,
    complete: false,
    progress: { repos, issues_read: tally.read, delivered },
    stopped,
    closed,
    next_cursor,
  };
  const text = `Read so far: ${repos.finished} of ${repos.total} repositories ` +
    `finished, ${tally.read} Issues, delivered ${delivered.period} in the period and ` +
    `${delivered.previous} in the previous one; stopped: ` +
    `${stopped.map(({ code }) => code).join(", ")}. Call again with next_cursor.`;
  return viewResult(text, data);
}

/** The last part: every block over all that was read, per repository for a project. */
function lastPart(
  head: Head,
  tally: Tally,
  spans: Spans,
  ending: OpError[],
  closed: object[],
  names?: Set<string>,
) {
  const { from, previousFrom, zone, dates, previousDates } = spans;
  const block = (indexes: number[], repo?: string) =>
    blockOf(tally, indexes, ending, repo);
  const daysOf = (indexes: number[], of: string[]) =>
    indexes.map((index, i) => ({ date: of[i], ...block([index]) }));
  const current = dayIndexes(spans);
  const before = dayIndexes(spans, true);
  const periodBlock = { ...block(current), days: daysOf(current, dates) };
  const previousBlock = {
    from: new Date(previousFrom).toISOString(),
    // The previous period ends just before this one starts.
    to: new Date(from).toISOString(),
    ...block(before),
    days: daysOf(before, previousDates),
  };
  const data = {
    ...head,
    period: periodBlock,
    previous: previousBlock,
    ...(names === undefined
      ? {}
      : {
          repos: [...names].map((repo) => ({
            repo,
            period: block(current, repo),
            previous: block(before, repo),
          })),
        }),
    closed,
    // A day's problems mark its whole period too.
    complete: periodBlock.complete && previousBlock.complete,
  };
  const text = [
    lineOf(`Period ${head.from} to ${head.to} (${zone})`, periodBlock),
    ...periodBlock.days.map((day) => lineOf(day.date, day)),
    lineOf(`Previous period from ${previousBlock.from} up to ${previousBlock.to}`,
      previousBlock),
    ...previousBlock.days.map((day) => lineOf(`Previous ${day.date}`, day)),
  ].join("\n");
  return viewResult(text, data);
}

type Property = NonNullable<Parameters<typeof inputs>[0]>[string];

const repoProperty: Property = {
  type: "string",
  minLength: 1,
  description: "OWNER/REPO, or github.com/OWNER/REPO",
};

const cursorProperty: Property = {
  type: "string",
  minLength: 1,
  description: "The `next_cursor` of an earlier answer, to go on from it",
};

const time = (description: string): Property =>
  ({ type: "string", minLength: 1, description });

const readOnly = { readOnlyHint: true };

export const qualityTools: readonly Tool[] = [
  {
    definition: {
      name: "quality_guide",
      title: "Read quality review guide",
      description: "The method and report format for a quality review of a period. " +
        "Call it before writing a quality review, and use `quality_metrics`, " +
        "`view_delivered` and `issue_read` for evidence. Nibfin schedules nothing: a " +
        "recurring report is the user's own scheduling in their client.",
      inputSchema: inputs(),
      annotations: readOnly,
    },
    run: () => Promise.resolve(toolResult(qualityGuide)),
  },
  {
    definition: {
      name: "issue_read",
      title: "Read Issue",
      description: "One Issue's title, state, close reason, labels, created and " +
        "closed times, body and comments. Comments come in pages: while `complete` " +
        "is false, call again with `cursor: next_cursor`; the body comes with the " +
        "first page only. Pull requests are refused. HTML comments over 200 " +
        "characters (Nibfin's hidden machine data) are answered as " +
        "`<!-- removed: N characters -->`; short markers stay. `raw: true` answers " +
        "the text unchanged on that call.",
      inputSchema: inputs({
        repo: repoProperty,
        issue: {
          type: "integer",
          minimum: 1,
          maximum: 2_147_483_647,
          description: "The Issue's number",
        },
        cursor: cursorProperty,
        raw: {
          type: "boolean",
          description: "true for the text as written, hidden HTML comments included",
        },
      }, ["repo", "issue"]),
      annotations: readOnly,
    },
    run: async (context, token, args) => {
      const name = repository(args.repo!);
      const { deps } = scoped(context);
      return toolResult(await issueRead(
        deps, token, name, args.issue!, args.cursor, args.raw === true));
    },
  },
  {
    definition: {
      name: "quality_metrics",
      title: "Show quality metrics",
      description: "For each day of a period and for the whole period: delivered " +
        "Issues, median hours from opening to delivery, the share of delivered " +
        "Issues that had `pending`, their median `pending` hours and reopenings; the " +
        "same for the previous period of the same length, and the Issues closed in " +
        `the period. The period is at most ${maxDays} days; without \`from\` and ` +
        "`to` it is the last 7 days including today. Pass the user's IANA time zone " +
        "as `time_zone`: without it the days are UTC days. Give exactly one of " +
        "`repo` or `project`; a project's answer also has each repository's " +
        "period and previous period. A long read comes in parts: call again with " +
        "`cursor: next_cursor` until an answer has none, and use that last part's " +
        "numbers; put the `closed` lists of all parts together. When the last " +
        "part's `complete` is false, say which numbers are incomplete; never " +
        "estimate.",
      inputSchema: inputs({
        repo: repoProperty,
        project: {
          type: "string",
          pattern: "^[A-Za-z0-9-]+$",
          description: "The project's id, as `projects` lists it",
        },
        org: {
          ...org,
          description: "The account `project` is looked up in, the signed-in user " +
            "without it; with `repo` it must be its owner",
        },
        from: time("The period's start: an RFC 3339 time with its offset, or a date"),
        to: time("The period's end, as `from`; a date includes that day. Now without it"),
        time_zone: time("The user's IANA time zone, as `Asia/Taipei`; UTC without it"),
        cursor: cursorProperty,
      }),
      annotations: readOnly,
    },
    run: async (context, token, args) => {
      try {
        return await qualityMetrics(context, token, args as QualityArguments);
      } catch (error) {
        // Retries used the last subrequests before the scope was known.
        throw error instanceof OutOfRoom ? noRoom() : error;
      }
    },
  },
];
