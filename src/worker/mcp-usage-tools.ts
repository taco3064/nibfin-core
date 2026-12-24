// The read-only MCP tools that show the token usage Core records on Issues (Proposal
// R14.25, R14.3): a repository's or a whole project's over a period of at most 7 days,
// and one Issue's. They
// read GitHub with the signed-in user's own token (R14.1), count only what the App's bot
// wrote (R4.60) and keep nothing (R2.12). What the model is to say with the numbers is
// in their descriptions (R14.26).
import { parseUsageRecord } from "../stages/usage-record.ts";
import { WorkerError } from "./http.ts";
import { type Arguments, inputs, org, type Tool, toolResult } from "./mcp-tools.ts";
import { badProjectCursor, projectUsage } from "./mcp-usage-project.ts";
import { repository } from "./repo-name.ts";
import { cursorFields, cursorOf, isAfter, isTime } from "./tool-cursor.ts";
import {
  type IssuePosition,
  type Period,
  type Position,
  readOneUsage,
  readRepoUsage,
} from "./token-usage-read.ts";
import { usageSummary, usageTables } from "./token-usage-sum.ts";
import { heldPeriod, maxPeriod, notes, signedReader } from "./usage-reader.ts";
import { maxProjectCursor } from "./usage-tally.ts";
import { claudeCodeStep } from "./user-steps.ts";

type Property = NonNullable<Parameters<typeof inputs>[0]>[string];

const day = 24 * 60 * 60_000;

const settingsStep = claudeCodeStep({
  what: "Changing `.nibfin/settings.json` or an `extend` file",
  say: "Open a maintenance pull request in <owner>/<repo> that sets the models for " +
    "<stage> in .nibfin/settings.json.",
  maintenancePr: true,
});

const guidance = "Token usage recorded by Nibfin on Issues (token counts only, never " +
  "money). When you suggest how to save, suggest only Nibfin's existing settings and " +
  "the documented practice: per-stage models in `.nibfin/settings.json` (`models`), a " +
  "station's `NIBFIN_MODEL`, and the docs site's page on " +
  "saving tokens (find it with `docs_search`). You may also suggest a role skill's " +
  "`extend` file (`skills` in `.nibfin/settings.json`, for example for `shape`, " +
  "`deliver` or `accept`). When the same kind of fix repeats over several " +
  "Issues and retries are high, suggest that the user write the project's own " +
  "convention or lesson into their own `extend` file or Proposal; say this is the " +
  "user's project setting, changed by the user through the maintenance route like " +
  "the rest of `.nibfin/settings.json`, and that Nibfin does not " +
  "write lessons back into a Proposal or skill by itself. Say that changing " +
  "settings is the user's step: `.nibfin/settings.json` is a protected path changed " +
  "through the maintenance route, not by Nibfin or this server. Tell the user the " +
  "route in these words, with the repository and the setting filled in: " +
  `${settingsStep} ` +
  "For a lesson, the sentence to say is \"Open a maintenance pull request in " +
  "<owner>/<repo> that adds this lesson to the <role> extend file.\" A Proposal kept " +
  "in Nibfin is not a protected path: it is edited in the chat. `NIBFIN_MODEL` is " +
  "set by the user on their own station and needs a nibfin-host restart. Nibfin " +
  "cannot read subscription quota left, pauses inside a Job or per-model token " +
  "counts; say so plainly and do not estimate them.";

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

/** The fields of a cursor of this server for the repository `repoName`. */
function read(value: string, repoName: string): Record<string, unknown> {
  const fields = cursorFields(value);
  if (
    fields === undefined ||
    typeof fields.repo !== "string" ||
    fields.repo.toLowerCase() !== repoName.toLowerCase() ||
    !isAfter(fields.after)
  ) {
    throw badCursor();
  }
  return fields;
}

/** The period and place a summary's cursor holds. */
function summaryCursor(value: string, repoName: string) {
  const { since, until, after, created, number } = read(value, repoName);
  const period = heldPeriod(since, until);
  if (
    period === undefined ||
    !(created === null || isTime(created)) ||
    !Number.isSafeInteger(number)
  ) {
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

/** Refuses a period given with a cursor that is not the cursor's own. */
function samePeriod(given: Given, period: Period): Period {
  if (
    (given.since ?? period.since) !== period.since ||
    (given.until ?? period.until) !== period.until
  ) {
    throw invalid("`since` and `until` must be those of the cursor, or left out");
  }
  return period;
}

/**
 * The repository or project a summary is asked about: the one given, else the one the
 * cursor was made for. A project that only the cursor names is left for it to tell.
 */
function formOf({ repo, project, cursor }: Arguments) {
  if (repo !== undefined && project !== undefined) {
    throw invalid("Give `repo` or `project`, not both");
  }
  if (repo !== undefined) {
    return { repo: repository(repo) };
  }
  if (project !== undefined) {
    return { project };
  }
  if (cursor === undefined) {
    throw invalid("Give `repo` or `project`");
  }
  const held = cursorFields(cursor, maxProjectCursor);
  if (typeof held?.project === "string") {
    return {};
  }
  try {
    return { repo: repository(held?.repo as string) };
  } catch {
    throw badProjectCursor();
  }
}

export const usageTools: readonly Tool[] = [
  {
    definition: {
      name: "usage_summary",
      title: "Summarize token usage",
      description: "Sums per stage and role the token usage of a repository or of a " +
        "whole project over a period of at most 7 days, by default the last 7, with " +
        "the providers and models used and the Issues that used the most or had the " +
        "highest retry share. Give exactly one of `repo` or `project`. For `repo`, " +
        "when `complete` is false, call again with `cursor: next_cursor` and add the " +
        "parts (counts and rows add up; merge the top lists and keep the top 5), or " +
        "narrow the period. For `project`, call again with `cursor: next_cursor` " +
        "until an answer has none, use only that last answer's numbers and add " +
        "nothing; when its `unread` is not empty, name those repositories and do not " +
        `call the sum complete. ${guidance}`,
      inputSchema: inputs({
        repo,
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
        since: time("The start of the period, 7 days before `until` without it"),
        until: time("The end of the period, a date included; now without it"),
        cursor,
      }),
      annotations: readOnly,
    },
    run: async (context, token, args) => {
      const form = formOf(args);
      const given: Given = {
        ...(args.since === undefined
          ? {}
          : { since: instant("since", args.since, false) }),
        ...(args.until === undefined
          ? {}
          : { until: instant("until", args.until, true) }),
      };
      const name = form.repo;
      if (name === undefined) {
        const call = { project: form.project, org: args.org, cursor: args.cursor };
        return projectUsage(context, token, call, (held) => held === undefined
          ? periodOf(given, context.deps.now())
          : samePeriod(given, held));
      }
      const owner = name.split("/")[0].toLowerCase();
      if (args.org !== undefined && args.org.toLowerCase() !== owner) {
        throw invalid("`org` is not the owner of `repo`");
      }
      let period: Period;
      let from: Position = { after: null, created: null, number: 0 };
      if (args.cursor === undefined) {
        period = periodOf(given, context.deps.now());
      } else {
        ({ period, from } = summaryCursor(args.cursor, name));
        samePeriod(given, period);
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
      title: "Show Issue token usage",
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
