// The read-only MCP tools that show the token usage Core records on Issues (Proposal
// R14.25, R14.3): a repository's over a period of at most 7 days, and one Issue's. They
// read GitHub with the signed-in user's own token (R14.1), count only what the App's bot
// wrote (R4.60) and keep nothing (R2.12). What the model is to say with the numbers is
// in their descriptions (R14.26).
import { parseUsageRecord } from "../stages/usage-record.ts";
import { appSlug, botOf } from "./github-app.ts";
import { WorkerError } from "./http.ts";
import { inputs, type Tool, type ToolContext, toolResult } from "./mcp-tools.ts";
import { repository } from "./repo-name.ts";
import { counted } from "./subrequests.ts";
import {
  type IssuePosition,
  type Period,
  type Position,
  readOneUsage,
  readRepoUsage,
  UsageSource,
} from "./token-usage-read.ts";
import { usageSummary, usageTables } from "./token-usage-sum.ts";

type Property = NonNullable<Parameters<typeof inputs>[0]>[string];

const day = 24 * 60 * 60_000;
const maxPeriod = 7 * day;
const maxCursor = 1024;
/** A GraphQL end cursor. */
const afterPattern = /^[A-Za-z0-9+/=_-]{1,256}$/;

const guidance = "Token usage recorded by Nibfin on Issues (token counts only, never " +
  "money). When you suggest how to save, suggest only Nibfin's existing settings and " +
  "the documented practice: per-stage models in `.nibfin/settings.json` (`models`, " +
  "Proposal R7.11), a station's `NIBFIN_MODEL` (R6.26), and the docs site's page on " +
  "saving tokens (find it with `docs_search`). You may also suggest a role skill's " +
  "`extend` file (`skills` in `.nibfin/settings.json`, for example for `shape`, " +
  "`deliver` or `accept`; R7.6). When the same kind of fix repeats over several " +
  "Issues and retries are high, suggest that the user write the project's own " +
  "convention or lesson into their own `extend` file or Proposal; say this is the " +
  "user's project setting, changed by the user through the maintenance route like " +
  "the rest of `.nibfin/settings.json` (R3.46, R3.51), and that Nibfin does not " +
  "write lessons back into a Proposal or skill by itself. Say that changing " +
  "settings is the user's step: `.nibfin/settings.json` is a protected path changed " +
  "through the " +
  "maintenance route, not by Nibfin or this server; `NIBFIN_MODEL` is set by the user " +
  "on their own station and needs a nibfin-host restart. Nibfin cannot read " +
  "subscription quota left, pauses inside a Job or per-model token counts; say so " +
  "plainly and do not estimate them.";

const notes = [
  "Token counts only, no money.",
  "A row sums every model of its runs, so per-model token counts are not available.",
  "Numbers are each Issue's running totals; an Issue that ran again after the period " +
    "counts in the later one.",
  "Subscription quota left and pauses inside a Job cannot be read.",
];

const repo: Property = {
  type: "string",
  minLength: 1,
  description: "OWNER/REPO, or github.com/OWNER/REPO",
};

const time = (description: string): Property => ({
  type: "string",
  pattern: "^\\d{4}-\\d{2}-\\d{2}(T\\d{2}:\\d{2}:\\d{2}(\\.\\d+)?" +
    "(Z|[+-]\\d{2}:\\d{2}))?$",
  description: `${description}: YYYY-MM-DD or an RFC 3339 date-time with Z or an offset`,
});

const cursor: Property = {
  type: "string",
  minLength: 1,
  description: "The `next_cursor` of an incomplete answer, to go on from it",
};

const invalid = (message: string) => new WorkerError(400, "INVALID_ARGUMENT", message);

/** The milliseconds of `value`; a date alone is that UTC day's `end` or start. */
function instant(name: string, value: string, end: boolean): number {
  const date = value.slice(0, 10);
  const midnight = Date.parse(`${date}T00:00:00Z`);
  const found = value === date ? midnight + (end ? day - 1 : 0) : Date.parse(value);
  // `Date.parse` takes 30 February for 2 March.
  if (
    Number.isNaN(midnight) ||
    Number.isNaN(found) ||
    new Date(midnight).toISOString().slice(0, 10) !== date
  ) {
    throw invalid(`\`${name}\` is not a date`);
  }
  return found;
}

interface Given {
  since?: number;
  until?: number;
}

function checked(period: Period): Period {
  if (period.since >= period.until) {
    throw invalid("`since` must be before `until`");
  }
  if (period.until - period.since > maxPeriod) {
    throw invalid("The period must be at most 7 days");
  }
  return period;
}

/** The period asked for, by default the 7 days before now. */
function periodOf({ since, until }: Given, now: number): Period {
  const end = until ?? now;
  return checked({ since: since ?? end - maxPeriod, until: end });
}

const badCursor = () => new WorkerError(
  422,
  "CURSOR_INVALID",
  "The cursor is not one of this call: send `next_cursor` as it came, with the same " +
    "`repo` as the call that answered it",
);

const cursorOf = (data: object) =>
  btoa(JSON.stringify({ v: 1, ...data }))
    .replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");

/** The fields of a cursor of this server for the repository `repoName`. */
function read(value: string, repoName: string): Record<string, unknown> {
  let data: unknown;
  try {
    if (value.length <= maxCursor && /^[A-Za-z0-9_-]+$/.test(value)) {
      data = JSON.parse(atob(value.replaceAll("-", "+").replaceAll("_", "/")));
    }
  } catch {
    // Refused below.
  }
  if (typeof data !== "object" || data === null) {
    throw badCursor();
  }
  const fields = data as Record<string, unknown>;
  if (
    fields.v !== 1 ||
    typeof fields.repo !== "string" ||
    fields.repo.toLowerCase() !== repoName.toLowerCase() ||
    !(fields.after === null ||
      (typeof fields.after === "string" && afterPattern.test(fields.after)))
  ) {
    throw badCursor();
  }
  return fields;
}

const isTime = (value: unknown): value is string =>
  typeof value === "string" && value.length <= 64 && !Number.isNaN(Date.parse(value));

/** The period and place a summary's cursor holds. */
function summaryCursor(value: string, repoName: string) {
  const { since, until, after, created, number } = read(value, repoName);
  if (
    !isTime(since) ||
    !isTime(until) ||
    !(created === null || isTime(created)) ||
    !Number.isSafeInteger(number)
  ) {
    throw badCursor();
  }
  const period = { since: Date.parse(since), until: Date.parse(until) };
  if (period.since >= period.until || period.until - period.since > maxPeriod) {
    throw badCursor();
  }
  const from: Position = {
    after: after as string | null,
    created,
    number: number as number,
  };
  return { period, from };
}

function issueCursor(value: string, repoName: string, issue: number): IssuePosition {
  const fields = read(value, repoName);
  const { after, usage, delivered } = fields;
  if (
    fields.issue !== issue ||
    typeof usage !== "boolean" ||
    typeof delivered !== "boolean"
  ) {
    throw badCursor();
  }
  return { after: after as string | null, usage, delivered };
}

/**
 * The reader of `repoName` for this request and the id of the App's bot, whose comments
 * alone count. The App names itself to its JWT only; the bot is read with the user's
 * token.
 */
async function signedReader(
  { deps, app, count }: ToolContext,
  token: string,
  repoName: string,
) {
  const counting = counted(deps, count);
  const source = new UsageSource(counting, token, count, repoName);
  // Only a request that already used up its calls, as on a refreshed token, ends here.
  const needRoom = () => {
    if (!source.room()) {
      const message = "This request has no GitHub call left; call again";
      throw new WorkerError(503, "TRY_AGAIN", message);
    }
  };
  needRoom();
  const slug = await appSlug(counting, app);
  needRoom();
  const bot = await botOf(counting, token, slug, "user");
  needRoom();
  return { source, botId: bot.id };
}

/**
 * The "Pull requests" and "Delivered" sections of a closing comment as Core wrote them;
 * `null` when either heading is missing. Their wording is not read.
 */
function deliveredSections(body: string): string | null {
  const lines = body.replaceAll("\r\n", "\n").split("\n");
  const start = lines.indexOf("### Pull requests");
  const delivered = lines.indexOf("### Delivered", start);
  if (start < 0 || delivered < 0) {
    return null;
  }
  const next = lines.findIndex((line, at) => at > delivered && line.startsWith("### "));
  return lines.slice(start, next < 0 ? lines.length : next).join("\n").trimEnd();
}

const readOnly = { readOnlyHint: true };

export const usageTools: readonly Tool[] = [
  {
    definition: {
      name: "usage_summary",
      description: "Sums per stage and role the token usage of a repository over a " +
        "period of at most 7 days, by default the last 7, with the providers and " +
        "models used and the Issues that used the most or had the highest retry " +
        "share. When `complete` is false, call again with `cursor: next_cursor` and " +
        "add the parts (counts and rows add up; merge the top lists and keep the top " +
        `5), or narrow the period. ${guidance}`,
      inputSchema: inputs({
        repo,
        since: time("The start of the period, 7 days before `until` without it"),
        until: time("The end of the period, a date included; now without it"),
        cursor,
      }, ["repo"]),
      annotations: readOnly,
    },
    run: async (context, token, args) => {
      const name = repository(args.repo!);
      const given: Given = {
        ...(args.since === undefined
          ? {}
          : { since: instant("since", args.since, false) }),
        ...(args.until === undefined
          ? {}
          : { until: instant("until", args.until, true) }),
      };
      let period: Period;
      let from: Position = { after: null, created: null, number: 0 };
      if (args.cursor === undefined) {
        period = periodOf(given, context.deps.now());
      } else {
        ({ period, from } = summaryCursor(args.cursor, name));
        if (
          (given.since ?? period.since) !== period.since ||
          (given.until ?? period.until) !== period.until
        ) {
          throw invalid("`since` and `until` must be those of the cursor, or left out");
        }
      }
      const { source, botId } = await signedReader(context, token, name);
      const { issues, skipped, next } =
        await readRepoUsage(source, botId, period, from);
      const since = new Date(period.since).toISOString();
      const until = new Date(period.until).toISOString();
      return toolResult({
        repo: name,
        since,
        until,
        complete: next === undefined,
        ...(next === undefined
          ? {}
          : {
              ...(next.created === null ? {} : { covered: next.created }),
              next_cursor: cursorOf({ repo: name, since, until, ...next }),
            }),
        skipped,
        ...usageSummary(issues),
        notes,
      });
    },
  },
  {
    definition: {
      name: "issue_usage",
      description: "The token usage of one Issue per stage and role and, when it is " +
        "delivered, the \"Pull requests\" and \"Delivered\" sections of its closing " +
        "comment. `usage` is null without a usage comment. When `complete` is false, " +
        `call again with \`cursor: next_cursor\` for the rest. ${guidance}`,
      inputSchema: inputs({
        repo,
        issue: {
          type: "integer",
          minimum: 1,
          maximum: 2_147_483_647,
          description: "The Issue's number",
        },
        cursor,
      }, ["repo", "issue"]),
      annotations: readOnly,
    },
    run: async (context, token, args) => {
      const name = repository(args.repo!);
      const number = args.issue!;
      const from = args.cursor === undefined
        ? undefined
        : issueCursor(args.cursor, name, number);
      const { source, botId } = await signedReader(context, token, name);
      const found = await readOneUsage(source, botId, number, from);
      const { issue, usage, delivered, skipped, next } = found;
      const entries = usage === undefined ? undefined : parseUsageRecord(usage.body);
      if (usage !== undefined && entries === undefined) {
        skipped.unreadable = { count: 1, urls: [usage.url] };
      }
      return toolResult({
        issue,
        usage: usage === undefined || entries === undefined
          ? null
          : {
              comment_url: usage.url,
              updated_at: usage.updatedAt,
              ...usageTables(entries),
            },
        delivered: delivered === undefined
          ? null
          : { comment_url: delivered.url, text: deliveredSections(delivered.body) },
        skipped,
        complete: next === undefined,
        ...(next === undefined
          ? {}
          : { next_cursor: cursorOf({ repo: name, issue: number, ...next }) }),
        notes,
      });
    },
  },
];
