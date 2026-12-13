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
import { type Position, type QualityIssue, readQuality } from "./quality-read.ts";
import { repository } from "./repo-name.ts";
import { counted, OutOfRoom } from "./subrequests.ts";
import { cursorFields, cursorOf, isAfter, isTime } from "./tool-cursor.ts";
import {
  listingCapped,
  noRoom,
  projectInScope,
  repoInScope,
  scoped,
} from "./tool-scope.ts";
import type { OpError } from "./view-errors.ts";
import { dateOf, datesBetween, type Period, zonedPeriod } from "./zoned-days.ts";

/** The most calendar days of one period. */
const maxDays = 7;
const hourMs = 60 * 60_000;

const eventsCapped: OpError = {
  code: "ISSUE_EVENTS_CAPPED",
  message: "An Issue has more events than one read holds",
};
const resumedPart: OpError = {
  code: "RESUMED_PART",
  message: "This answer holds only what was read from the cursor on; merge its rows " +
    "with those of the earlier parts",
};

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

/** What a cursor holds: the call it goes on, and where. */
interface Resumed {
  scope: Partial<Scope> & { org: string };
  period: Period;
  position: Position;
}

const optionalText = (value: unknown): value is string | undefined =>
  value === undefined || typeof value === "string";

function resumedFrom(cursor: string, now: number): Resumed {
  const {
    org: account, project, repo, from, to, time_zone: zone, id, after, created, number,
  } = cursorFields(cursor) ?? {};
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
  return {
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

/** The sums of one block: a day or a whole period. */
interface Tally {
  delivered: number;
  leads: number[];
  pendings: number[];
  reopens: number;
  problems: Map<string, OpError>;
}

/** A period with the tallies of its whole and of each of its days. */
interface Span {
  from: number;
  to: number;
  total: Tally;
  days: Map<string, Tally>;
}

const tally = (): Tally =>
  ({ delivered: 0, leads: [], pendings: [], reopens: 0, problems: new Map() });

const span = (from: number, to: number, dates: string[]): Span => ({
  from,
  to,
  total: tally(),
  days: new Map(dates.map((date) => [date, tally()])),
});

/** The tallies the instant `at` counts in: its day's and its period's; else none. */
function talliesOf(spans: Span[], at: number, zone: string): Tally[] {
  const found = spans.find(({ from, to }) => at >= from && at <= to);
  const day = found?.days.get(dateOf(at, zone));
  return found === undefined || day === undefined ? [] : [found.total, day];
}

const allTallies = (spans: Span[]) =>
  spans.flatMap(({ total, days }) => [total, ...days.values()]);

const note = (into: Tally[], problem: OpError) =>
  into.forEach(({ problems }) => problems.set(problem.code, problem));

/** Adds `issue` to the blocks its delivery and its reopenings fall in. */
function count(spans: Span[], issue: QualityIssue, zone: string): void {
  const { delivered, closedAt, createdAt, pendingMs, reopenedAt } = issue;
  if (delivered) {
    const into = talliesOf(spans, closedAt!, zone);
    for (const block of into) {
      block.delivered += 1;
      block.leads.push(closedAt! - createdAt);
      if (typeof pendingMs === "number") {
        block.pendings.push(pendingMs);
      }
    }
    if (pendingMs === undefined) {
      note(into, eventsCapped);
    }
  }
  for (const at of reopenedAt) {
    for (const block of talliesOf(spans, at, zone)) {
      block.reopens += 1;
    }
  }
  if (!issue.reopensComplete) {
    note(allTallies(spans), eventsCapped);
  }
}

const rounded = (value: number, digits: number) =>
  Math.round(value * 10 ** digits) / 10 ** digits;

const hours = (ms: number) => rounded(ms / hourMs, 1);

/** The median of `times` in hours, the mean of the middle two of an even count. */
function medianHours(times: number[]): number | null {
  if (times.length === 0) {
    return null;
  }
  const sorted = [...times].sort((a, b) => a - b);
  const middle = (sorted.length - 1) / 2;
  return hours((sorted[Math.floor(middle)] + sorted[Math.ceil(middle)]) / 2);
}

interface Block {
  delivered: number;
  lead_time_median_hours: number | null;
  pending_share: { numerator: number; denominator: number; value: number | null };
  pending_median_hours: number | null;
  reopens: number;
  complete: boolean;
  incomplete?: OpError[];
}

/** `block` as answered: an incomplete one has its counts but no median or share. */
function blockOf({ delivered, leads, pendings, reopens, problems }: Tally): Block {
  const complete = problems.size === 0;
  return {
    delivered,
    lead_time_median_hours: complete ? medianHours(leads) : null,
    pending_share: {
      numerator: pendings.length,
      denominator: delivered,
      value: complete && delivered > 0 ? rounded(pendings.length / delivered, 3) : null,
    },
    pending_median_hours: complete ? medianHours(pendings) : null,
    reopens,
    complete,
    ...(complete ? {} : { incomplete: [...problems.values()] }),
  };
}

const daysOf = ({ days }: Span) =>
  [...days].map(([date, block]) => ({ date, ...blockOf(block) }));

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

/** What one read Issue adds to the metrics, for a client to merge the parts. */
function rowOf(issue: QualityIssue, spans: Span[]): object[] {
  const within = (at: number) =>
    spans.some(({ from, to }) => at >= from && at <= to);
  const { repo, number, createdAt, closedAt, pendingMs, reopensComplete } = issue;
  const delivered = issue.delivered && within(closedAt!);
  const reopened = issue.reopenedAt.filter(within);
  if (!delivered && reopened.length === 0 && reopensComplete) {
    return [];
  }
  const known = delivered && pendingMs !== undefined;
  return [{
    repo,
    number,
    created_at: new Date(createdAt).toISOString(),
    delivered_at: delivered ? new Date(closedAt!).toISOString() : null,
    had_pending: known ? pendingMs !== null : null,
    pending_hours: known && pendingMs !== null ? hours(pendingMs) : null,
    reopened_at: reopened.map((at) => new Date(at).toISOString()),
    events_complete: reopensComplete && (!delivered || pendingMs !== undefined),
  }];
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
  const { from, to, zone, dates } = period;
  const previousFrom = from - (to - from);
  const current = span(from, to, dates);
  const previous = span(previousFrom, from - 1,
    previousFrom < from ? datesBetween(previousFrom, from - 1, zone) : []);
  const spans = [current, previous];

  const { scope, repos, capped } =
    await scopeOf(context, token, resumed?.scope ?? args);
  const read = await readQuality(
    counted(context.deps, context.count), token, context.count, repos,
    new Date(previousFrom).toISOString(), resumed?.position);

  const problems = [
    ...(resumed === undefined ? [] : [resumedPart]),
    ...(capped ? [listingCapped] : []),
    ...read.problems,
  ];
  problems.forEach((problem) => note(allTallies(spans), problem));
  read.issues.forEach((issue) => count(spans, issue, zone));

  const complete = allTallies(spans).every((block) => block.problems.size === 0);
  const iso = (at: number) => new Date(at).toISOString();
  const closed = read.issues
    .filter(({ closedAt }) =>
      closedAt !== undefined && closedAt >= from && closedAt <= to)
    .sort((a, b) => a.closedAt! - b.closedAt!)
    .map(({ repo, number, title, url, closedAt, delivered }) =>
      ({ repo, number, title, url, closed_at: iso(closedAt!), delivered }));
  const periodBlock = { ...blockOf(current.total), days: daysOf(current) };
  const previousBlock = {
    from: iso(previousFrom),
    // The previous period ends just before this one starts.
    to: iso(from),
    ...blockOf(previous.total),
    days: daysOf(previous),
  };
  const data = {
    from: iso(from),
    to: iso(to),
    time_zone: zone,
    scope,
    period: periodBlock,
    previous: previousBlock,
    closed,
    complete,
    ...(complete ? {} : { rows: read.issues.flatMap((issue) => rowOf(issue, spans)) }),
    ...(read.next === undefined
      ? {}
      : {
          next_cursor: cursorOf({
            ...scope,
            from: iso(from),
            to: iso(to),
            time_zone: zone,
            id: read.next.repo,
            after: read.next.after,
            created: read.next.created,
            number: read.next.number,
          }),
        }),
  };
  const text = [
    lineOf(`Period ${data.from} to ${data.to} (${zone})`, periodBlock),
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
      description: "One Issue's title, state, close reason, labels, created and " +
        "closed times, body and comments. Comments come in pages: while `complete` " +
        "is false, call again with `cursor: next_cursor`; the body comes with the " +
        "first page only. Pull requests are refused.",
      inputSchema: inputs({
        repo: repoProperty,
        issue: {
          type: "integer",
          minimum: 1,
          maximum: 2_147_483_647,
          description: "The Issue's number",
        },
        cursor: cursorProperty,
      }, ["repo", "issue"]),
      annotations: readOnly,
    },
    run: async (context, token, args) => {
      const name = repository(args.repo!);
      const { deps } = scoped(context);
      return toolResult(
        await issueRead(deps, token, name, args.issue!, args.cursor));
    },
  },
  {
    definition: {
      name: "quality_metrics",
      description: "For each day of a period and for the whole period: delivered " +
        "Issues, median hours from opening to delivery, the share of delivered " +
        "Issues that had `pending`, their median `pending` hours and reopenings; the " +
        "same for the previous period of the same length, and the Issues closed in " +
        `the period. The period is at most ${maxDays} days; without \`from\` and ` +
        "`to` it is the last 7 days including today. Pass the user's IANA time zone " +
        "as `time_zone`: without it the days are UTC days. Give exactly one of " +
        "`repo` or `project`. When `complete` is false, call again with " +
        "`cursor: next_cursor` while there is one, merge the `rows` of all parts by " +
        "repository and number, and compute medians and shares only from complete " +
        "data; never estimate.",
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
