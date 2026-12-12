// The token-usage comment of an Issue (Proposal R6.36): after every agent run Core
// adds the run's token counts to one marked comment, which shows them per stage and
// keeps them in a hidden record per job and role. Only counts are kept, never money.
import {
  addCounts,
  type RunUsage,
  type TokenCounts,
  tokenColumns,
} from "../agent/index.ts";
import { isRecord } from "../agent/json.ts";
import { modelPattern } from "../agent/provider.ts";
import {
  type ActingClient,
  findMarkedComment,
  IssueClosedError,
  type IssueRef,
  upsertMarkedComment,
} from "../github/index.ts";
import { isStage, type Stage } from "../host/job.ts";
import type { StageJob } from "./agent.ts";
import { untracked } from "./progress.ts";

export const usageCommentKey = "usage";

/** The runs of one role in one job. */
interface Entry {
  job: string;
  stage: Stage;
  role: string;
  runs: number;
  total: TokenCounts;
  /** Runs other than the role's first of its stage on the Issue, and their counts. */
  retries: number;
  retry: TokenCounts;
  used: Array<{ provider: string; model: string }>;
  partial: boolean;
  /** The counted runs, `<session>:<turn>`; each is counted once. */
  keys: string[];
}

/** One finished agent run. */
export interface FinishedRun {
  role: string;
  /** The CLI's session id, or one Core made up when the CLI's cannot name the run. */
  session: string;
  /** 1 for a session's first run, 2 for the retry in the same session. */
  turn: number;
  provider: string;
  usage: RunUsage;
}

export const sessionPattern = /^[A-Za-z0-9._-]{1,128}$/;
const jobPattern = /^[A-Za-z0-9-]{1,64}$/;
const namePattern = /^[a-z][a-z0-9-]{0,63}$/;
const keyPattern = /^[A-Za-z0-9._-]{1,128}:[1-9]$/;
const recordPattern = /\n<!-- usage-data:([A-Za-z0-9_-]+) -->$/;

const matches = (pattern: RegExp, value: unknown): value is string =>
  typeof value === "string" && pattern.test(value);

const isCount = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0;

function isCounts(value: unknown): value is TokenCounts {
  return (
    isRecord(value) &&
    tokenColumns.every((column) => value[column] === undefined || isCount(value[column]))
  );
}

function isUse(value: unknown): boolean {
  return (
    isRecord(value) &&
    matches(namePattern, value.provider) &&
    matches(modelPattern, value.model)
  );
}

function isEntry(value: unknown): value is Entry {
  return (
    isRecord(value) &&
    matches(jobPattern, value.job) &&
    isStage(value.stage) &&
    matches(namePattern, value.role) &&
    isCount(value.runs) &&
    isCount(value.retries) &&
    isCounts(value.total) &&
    isCounts(value.retry) &&
    Array.isArray(value.used) &&
    value.used.every(isUse) &&
    typeof value.partial === "boolean" &&
    Array.isArray(value.keys) &&
    value.keys.every((key) => matches(keyPattern, key))
  );
}

/** The hidden record of a usage comment; `undefined` when it cannot be read. */
function parseRecord(body: string): Entry[] | undefined {
  const encoded = recordPattern.exec(body.replaceAll("\r\n", "\n").trimEnd())?.[1];
  if (encoded === undefined) {
    return undefined;
  }
  try {
    const value: unknown = JSON.parse(Buffer.from(encoded, "base64url").toString());
    return Array.isArray(value) && value.every(isEntry) ? value : undefined;
  } catch {
    return undefined;
  }
}

/** `entries` with `run` of job `job` added; `undefined` when it is counted already. */
function addRun(
  entries: readonly Entry[],
  job: string,
  stage: Stage,
  run: FinishedRun,
): Entry[] | undefined {
  const { role, provider, usage } = run;
  const key = `${run.session}:${run.turn}`;
  const index = entries.findIndex((entry) => entry.job === job && entry.role === role);
  const known: Entry = entries[index] ?? {
    job,
    stage,
    role,
    runs: 0,
    total: {},
    retries: 0,
    retry: {},
    used: [],
    partial: false,
    keys: [],
  };
  if (known.keys.includes(key)) {
    return undefined;
  }
  const isRetry = entries.some((entry) => entry.stage === stage && entry.role === role);
  const counts = usage.models.reduce<TokenCounts>(addCounts, {});
  const used = [...known.used];
  for (const { model } of usage.models) {
    if (!used.some((use) => use.provider === provider && use.model === model)) {
      used.push({ provider, model });
    }
  }
  const entry: Entry = {
    ...known,
    runs: known.runs + 1,
    total: addCounts(known.total, counts),
    retries: known.retries + (isRetry ? 1 : 0),
    retry: isRetry ? addCounts(known.retry, counts) : known.retry,
    used,
    partial: known.partial || usage.partial,
    keys: [...known.keys, key],
  };
  return index === -1 ? [...entries, entry] : entries.with(index, entry);
}

const stageOrder: readonly Stage[] = ["scope", "shape", "deliver", "review", "repair"];

function stageName(stage: Stage): string {
  return `${stage[0].toUpperCase()}${stage.slice(1)}`;
}

/** The four cells of `counts`; `—` for a count no run reported. */
function cells(counts: TokenCounts): string[] {
  return tokenColumns.map((column) => String(counts[column] ?? "—"));
}

/** One table row for the entries of a stage, or of the whole Issue. */
function row(label: string, entries: readonly Entry[]): string {
  const sum = (pick: (entry: Entry) => number) =>
    entries.reduce((total, entry) => total + pick(entry), 0);
  const counts = (pick: (entry: Entry) => TokenCounts) =>
    entries.map(pick).reduce<TokenCounts>(addCounts, {});
  const retried = sum((entry) => entry.retries) > 0;
  const none = { uncachedInput: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
  const used = new Set(
    entries.flatMap((entry) =>
      entry.used.map(({ provider, model }) => `\`${provider}\` \`${model}\``),
    ),
  );
  const incomplete = entries.some((entry) => entry.partial) ? " (incomplete)" : "";
  const values = [
    `${label}${incomplete}`,
    String(sum((entry) => entry.runs)),
    ...cells(counts((entry) => entry.total)),
    ...cells(retried ? counts((entry) => entry.retry) : none),
    [...used].join(", "),
  ];
  return `| ${values.join(" | ")} |`;
}

const headings = [
  "Stage",
  "Runs",
  "Uncached input",
  "Cache read",
  "Cache write",
  "Output",
  "Retry uncached input",
  "Retry cache read",
  "Retry cache write",
  "Retry output",
  "Provider and model",
];

/** The "Token usage" section: one row per stage, then the total. */
function summary(entries: readonly Entry[]): string {
  const rank = (stage: Stage) => {
    const index = stageOrder.indexOf(stage);
    return index === -1 ? stageOrder.length : index;
  };
  const stages = [...new Set(entries.map((entry) => entry.stage))].toSorted(
    (a, b) => rank(a) - rank(b),
  );
  const lines = [
    "### Token usage",
    "",
    `| ${headings.join(" | ")} |`,
    `|${" --- |".repeat(headings.length)}`,
    ...stages.map((stage) =>
      row(
        stageName(stage),
        entries.filter((entry) => entry.stage === stage),
      ),
    ),
    row("**Total**", entries),
    "",
    "Retry counts every run of a role other than its first on this Issue; they are " +
      "part of the totals.",
  ];
  if (entries.some((entry) => entry.partial)) {
    lines.push(
      "(incomplete): a run ended without a final report, so only what the CLI had " +
        "reported is counted.",
    );
  }
  return lines.join("\n");
}

function commentBody(entries: readonly Entry[]): string {
  const record = Buffer.from(JSON.stringify(entries)).toString("base64url");
  return `${summary(entries)}\n\n<!-- usage-data:${record} -->`;
}

async function write(
  job: StageJob,
  client: ActingClient,
  run: FinishedRun,
): Promise<void> {
  const { context, deps } = job;
  const issue = { ...context.repo, number: context.issue };
  const comment = await findMarkedComment(client, issue, usageCommentKey);
  const entries = comment === undefined ? [] : parseRecord(comment.body);
  if (entries === undefined) {
    deps.log(
      `The token usage record of ${comment?.url} cannot be read; it is left as it is ` +
        "and this run is not recorded",
    );
    return;
  }
  const { id, stage } = context.route.job;
  const next = addRun(entries, id, stage, run);
  if (next !== undefined) {
    await upsertMarkedComment(client, issue, usageCommentKey, commentBody(next));
  }
}

/**
 * Adds `run` to the Issue's usage comment. A failure is only logged: it neither fails
 * the stage nor adds `pending`. An Issue closed during the Job is thrown instead. The
 * write does not count as the stage's progress.
 */
export async function recordRunUsage(job: StageJob, run: FinishedRun): Promise<void> {
  try {
    await write(job, untracked(job.client), run);
  } catch (error) {
    // Not a failed write: the Issue was closed, which ends the Job (Proposal R4.64).
    if (error instanceof IssueClosedError) {
      throw error;
    }
    job.deps.log(`Could not record the run's token usage: ${(error as Error).message}`);
  }
}

/** The "Token usage" section a closing comment ends with, from the usage comment. */
export async function readUsageSummary(
  client: ActingClient,
  issue: IssueRef,
  log: (line: string) => void,
): Promise<string> {
  const comment = await findMarkedComment(client, issue, usageCommentKey);
  const entries = comment === undefined ? undefined : parseRecord(comment.body);
  if (entries !== undefined) {
    return summary(entries);
  }
  if (comment !== undefined) {
    log(`The token usage record of ${comment.url} cannot be read`);
  }
  return "### Token usage\n\nNo agent run was recorded.";
}
