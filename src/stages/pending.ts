import { AgentError } from "../agent/index.ts";
import {
  type ActingClient,
  commentMarker,
  findMarkedComment,
  GitHubError,
  type IssueComment,
  type IssueRef,
  type MarkedComment,
  nibfinLabels,
  rateLimitOf,
  readIssueComment,
  readIssueRecord,
  readLastUnlabeled,
  type ExhaustedLimit,
  setLabels,
  upsertMarkedComment,
} from "../github/index.ts";
import { readExhaustedLimit } from "../github/rate-limit.ts";
import type { ConfigErrorCode } from "../config/index.ts";
import { NoProgressError } from "./errors.ts";
import {
  currentCause,
  isPendingCurrent,
  parseRepairRecord,
  pendingCommentKey,
  recordApplies,
  repairCommentKey,
  type RepairState,
  type RepairStatusInput,
  scopeRequestCommentKey,
} from "./repair-record.ts";
import { unconfirmed } from "./shape-wrong.ts";
import { configFileName } from "../config/file-name.ts";

export { pendingCommentKey } from "./repair-record.ts";

/** Failures that usually pass on their own: network, GitHub or a single agent run. */
export const temporaryCodes: ReadonlySet<string> = new Set([
  "GITHUB_READ_FAILED",
  "GITHUB_WRITE_UNCONFIRMED",
  "STAGE_GIT_FAILED",
  "TOOL_INSTALL_FAILED",
  "AGENT_RUN_FAILED",
  "STAGE_RESULT_INVALID",
  "GITHUB_RATE_LIMITED",
]);

/**
 * An invalid `.nibfin/settings.json`: while it stays invalid Core refuses every agent
 * Job of the repository, the repair agent's included, so the repair stage advises a
 * person itself.
 */
export const configInvalidCode: ConfigErrorCode = "CONFIG_INVALID";

/**
 * A `.nibfin/settings.json` skill entry names a path Core will not read (Proposal
 * R7.7).
 */
const skillPathInvalidCode: ConfigErrorCode = "CONFIG_SKILL_PATH_INVALID";

/** The next step after a rejected skill path (Proposal R1.14). */
const skillPathStep =
  `Fix or remove the \`${configFileName}\` skill entry the message names on the ` +
  "default branch, then remove the `pending` label.";

/** GitHub answered and refused a write, e.g. a body it will not take. */
const rejectedCode = "GITHUB_WRITE_REJECTED";

/** The provider's usage limit stopped the agent; it is not over before the reset. */
export const usageLimitCode = "AGENT_USAGE_LIMIT";

/** A cause code Core reports to nibfin-host as a failed Job's result. */
export const causeCodePattern = /^[A-Z][A-Z0-9_]{0,63}$/;

/** The code of a failure, if it carries one. */
export function codeOf(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return undefined;
  }
  return typeof error.code === "string" ? error.code : undefined;
}

/** A failure as its code, if any, and its message, as the Job log shows it. */
export function describeFailure(error: unknown): string {
  if (!(error instanceof Error)) {
    return String(error);
  }
  const { code } = error as { code?: unknown };
  return typeof code === "string" ? `${code}: ${error.message}` : error.message;
}

/**
 * The sentence a `pending` comment carries for a failure that looks temporary. Only
 * `pendingBody` writes it; the repair stage reads it.
 */
export const temporarySentence =
  "This looks temporary (network, GitHub or a single agent run); removing the " +
  "label retries it.";

/** The start of the usage-limit note; `it resets at` follows when the CLI said so. */
export const usageLimitLead = "The provider's usage limit was reached;";

/** When to remove `pending` after a usage-limit stop, outside the fenced message. */
function usageLimitNote(reset: string | undefined): string {
  return reset === undefined
    ? `${usageLimitLead} the CLI did not report when it ` +
        "resets. Remove the `pending` label after the limit resets to continue."
    : `${usageLimitLead} it resets at \`${reset}\`. Remove ` +
        "the `pending` label after that time to continue.";
}

/** The stage a `pending` comment names on its `- Stage:` line (only the repair stage). */
export type PendingStage = "repair";

/** What Core's own lines of a cause comment say (see `readCause`). */
export interface PendingCause {
  /** The `- Code:` value; absent for `none` or when there is no such line. */
  code: string | undefined;
  /** The `- Run:` URL of the run that stopped. */
  run: string | undefined;
  /** Whether the trailer carries `temporarySentence`. */
  temporary: boolean;
  /** The usage-limit reset as the CLI reported it, from the trailer. */
  reset: string | undefined;
  /** Whether the header says the repair stage itself failed (`- Stage: \`repair\``). */
  fromRepair: boolean;
}

/** A `pending` comment body split at its message fence (`splitPendingBody`). */
interface PendingParts {
  /** The lines before the fence (the whole body when there is no fence). */
  header: readonly string[];
  /** The lines inside the fence; absent when there is no fence. */
  message: readonly string[] | undefined;
  /** The lines after the fence (the whole body when there is no fence). */
  trailer: readonly string[];
}

/**
 * Splits a `pending` comment body into Core's header, the fenced failure message and
 * Core's trailer. The fence opens at the first ```` ```text ```` line and closes at the
 * last ```` ``` ```` line after it, so a message holding fence lines of its own stays
 * inside it.
 */
function splitPendingBody(body: string): PendingParts {
  const lines = body.split("\n");
  const open = lines.indexOf("```text");
  const close = lines.lastIndexOf("```");
  if (open === -1 || close <= open) {
    return { header: lines, message: undefined, trailer: lines };
  }
  return {
    header: lines.slice(0, open),
    message: lines.slice(open + 1, close),
    trailer: lines.slice(close + 1),
  };
}

/**
 * The failure message a `pending` comment quotes in its fence, or `undefined` when the
 * body has no fence (the run-log form `pendingBody` writes after GitHub rejected the
 * body with the message).
 */
export function readPendingMessage(body: string): string | undefined {
  return splitPendingBody(body).message?.join("\n");
}

/**
 * Reads a `pending` comment body. Only Core's own lines count: the header before the
 * fence and the trailer after it (the whole body when there is no fence,
 * `splitPendingBody`), so a failure message inside the fence cannot fake a code, the
 * temporary sentence or a reset time.
 */
export function readPendingCause(body: string): PendingCause {
  const { header, trailer } = splitPendingBody(body);
  const code = header
    .map((line) => /^- Code: `([A-Z0-9_]+)`$/.exec(line)?.[1])
    .find((value) => value !== undefined);
  const reset = trailer
    .filter((line) => line.startsWith(usageLimitLead))
    .map((line) => /it resets at `([^`]+)`/.exec(line)?.[1])
    .find((value) => value !== undefined);
  const run = header
    .map((line) => /^- Run: (https:\/\/\S+)$/.exec(line)?.[1])
    .find((value) => value !== undefined);
  return {
    code,
    run,
    temporary: trailer.includes(temporarySentence),
    reset,
    fromRepair: header.includes("- Stage: `repair`"),
  };
}

const stopLead = "<!-- nibfin:stop at=";

/**
 * The hidden stop line Core writes right after the marker of a cause comment: when it
 * was written (so every write for a new stop changes the body and its `updated_at`)
 * and, with `facts`, the stop's code, run, temporary flag and reset. Values are
 * URI-encoded, so they hold no space and no `-->`.
 */
export function stopLine(at: Date, facts?: CauseFacts): string {
  const parts = [`${stopLead}${at.toISOString()}`];
  if (facts?.code !== undefined) {
    parts.push(`code=${facts.code}`);
  }
  if (facts?.run !== undefined) {
    parts.push(`run=${encodeURIComponent(facts.run)}`);
  }
  if (facts?.temporary === true) {
    parts.push("temporary=true");
  }
  if (facts?.reset !== undefined) {
    parts.push(`reset=${encodeURIComponent(facts.reset)}`);
  }
  return `${parts.join(" ")} -->`;
}

function decoded(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  try {
    return decodeURIComponent(value);
  } catch {
    return undefined;
  }
}

/** The facts of a stop line as `stopLine` writes it; `undefined` for any other line. */
function parseStopLine(line: string): CauseFacts | undefined {
  const match = /^<!-- nibfin:stop at=\S+((?: [a-z]+=\S+)*) -->$/.exec(line);
  if (match === null) {
    return undefined;
  }
  const fields = new Map(
    match[1]
      .split(" ")
      .filter((part) => part !== "")
      .map((part) => {
        const split = part.indexOf("=");
        return [part.slice(0, split), part.slice(split + 1)];
      }),
  );
  const code = fields.get("code");
  return {
    code: code !== undefined && /^[A-Z0-9_]+$/.test(code) ? code : undefined,
    run: decoded(fields.get("run")),
    temporary: fields.get("temporary") === "true",
    reset: decoded(fields.get("reset")),
  };
}

/** A cause comment: its marker key and its body as stored, marker line included. */
export interface CauseText {
  key: string;
  body: string;
}

/**
 * What Core's own lines of a cause comment say. A `pending` comment is read by
 * `readPendingCause`. A `scope-request` comment also holds the Scope agent's reason
 * and request text, so only its first two lines count: the exact marker, then a stop
 * line, whose facts it returns (a failed write's code, run, temporary flag and reset).
 * Anything from line 3 on is never read, and a comment without that stop line (one
 * written before Core wrote it) has no code. A Scope comment never names the repair
 * stage.
 */
export function readCause(comment: CauseText): PendingCause {
  if (comment.key !== scopeRequestCommentKey) {
    return readPendingCause(comment.body);
  }
  const [marker, line = ""] = comment.body.split("\n");
  const facts =
    marker === commentMarker(scopeRequestCommentKey) ? parseStopLine(line) : undefined;
  return {
    code: facts?.code,
    run: facts?.run,
    temporary: facts?.temporary ?? false,
    reset: facts?.reset,
    fromRepair: false,
  };
}

function isTemporary(error: unknown, code: string | undefined): boolean {
  if (error instanceof NoProgressError) {
    return error.temporary;
  }
  if (error instanceof GitHubError && rateLimitOf(error.cause) !== undefined) {
    return true;
  }
  return code !== undefined && temporaryCodes.has(code);
}

/** The facts of a stop that a cause comment states, without the stage. */
export type CauseFacts = Omit<PendingCause, "fromRepair">;

/**
 * The facts `pendingBody` states for `error` in run `url`: its code, the run, whether
 * it looks temporary and, for a usage limit only, the reset the CLI reported.
 */
export function pendingCauseOf(error: unknown, url: string | undefined): CauseFacts {
  const code = codeOf(error);
  const reset =
    code === usageLimitCode && error instanceof AgentError
      ? error.usageLimitReset
      : undefined;
  return { code, run: url, temporary: isTemporary(error, code), reset };
}

/**
 * The `pending` comment body for `error`. Without `withMessage` the fenced message
 * block is replaced by a pointer to the run log, where the full message always goes.
 */
export function pendingBody(
  error: unknown,
  url: string | undefined,
  withMessage = true,
  stage?: PendingStage,
): string {
  const { code, temporary, reset } = pendingCauseOf(error, url);
  const message = error instanceof Error ? error.message : String(error);
  const lines = [
    "Nibfin stopped and needs a person.",
    "",
    `- Code: \`${code ?? "none"}\``,
    `- Run: ${url ?? "unknown"}`,
    ...(stage === undefined ? [] : [`- Stage: \`${stage}\``]),
    "",
    ...(withMessage
      ? ["```text", message, "```"]
      : ["The full message is in the run log."]),
    "",
  ];
  if (code === usageLimitCode) {
    lines.push(usageLimitNote(reset), "");
  }
  if (code === skillPathInvalidCode) {
    lines.push(skillPathStep, "");
  }
  if (temporary) {
    lines.push(temporarySentence, "");
  }
  lines.push("Remove the `pending` label to continue.");
  return lines.join("\n");
}

/**
 * Upserts the marked comment `key` on `issue` with `render(true)`. When GitHub
 * rejects it (`GITHUB_WRITE_REJECTED`, e.g. a very long message), it writes
 * `render(false)`, the body without the message, once more. Any other failure is
 * thrown.
 */
export async function upsertPersonComment(
  client: ActingClient,
  issue: IssueRef,
  key: string,
  render: (withMessage: boolean) => string,
): Promise<MarkedComment> {
  try {
    return await upsertMarkedComment(client, issue, key, render(true));
  } catch (failure) {
    if (codeOf(failure) !== rejectedCode) {
      throw failure;
    }
    return upsertMarkedComment(client, issue, key, render(false));
  }
}

/**
 * Upserts the cause comment `key` of a new stop on `issue`: a fresh stop line (`stopLine`
 * at `now()`, with `facts` when given) right after the marker, then `render`'s text,
 * through `upsertPersonComment` (both bodies share the stop line). The stop line makes
 * every write for a new stop change the body, even when the text is the same as before,
 * so its `updated_at` moves past the last removal of `pending`.
 */
export async function upsertCauseComment(
  client: ActingClient,
  issue: IssueRef,
  key: string,
  render: (withMessage: boolean) => string,
  facts?: CauseFacts,
  now: () => Date = () => new Date(),
): Promise<MarkedComment> {
  const line = stopLine(now(), facts);
  return upsertPersonComment(
    client,
    issue,
    key,
    (withMessage) => `${line}\n${render(withMessage)}`,
  );
}

/**
 * Asks a person to act on `issue` after `error`: upserts the marked `pending`
 * comment and adds `pending`, confirmed by the read-back labels. Nothing runs for
 * the Issue while `pending` is present; removing it is the go-ahead. When
 * GitHub rejects the comment (`GITHUB_WRITE_REJECTED`, e.g. a very long message), it
 * writes it once more without the message, then adds the label as usual. With
 * `stage` the comment names the stage that failed (`- Stage:`); the repair stage
 * passes `repair`, so it does not start again for that stop (Proposal R4.50).
 */
export async function requestPerson(
  client: ActingClient,
  issue: IssueRef,
  error: unknown,
  url: string | undefined,
  stage?: PendingStage,
): Promise<void> {
  await upsertCauseComment(client, issue, pendingCommentKey, (withMessage) =>
    pendingBody(error, url, withMessage, stage),
  );
  await addPendingLabel(client, issue);
}

/** Adds `pending`, confirmed by the read-back labels. */
async function addPendingLabel(client: ActingClient, issue: IssueRef): Promise<void> {
  const labels = await setLabels(client, issue, { add: [nibfinLabels.pending] });
  if (!labels.includes(nibfinLabels.pending)) {
    throw unconfirmed("add pending", "The read-back labels lack pending");
  }
}

/** A cause comment as REST reads it, with its marker key. */
export interface CauseComment extends IssueComment {
  key: string;
}

/**
 * What decides whether a `pending` Issue is being repaired, for the Dashboard among
 * other readers (R9.52), with the chosen cause comment as REST reads it.
 */
export interface RepairInput extends RepairStatusInput {
  pendingComment: CauseComment | null;
  record: RepairState | null;
}

/** Nibfin's marked comment `key` on `issue` by REST (for `updated_at`), if any. */
async function readCauseComment(
  client: ActingClient,
  issue: IssueRef,
  key: string,
): Promise<CauseComment | null> {
  const marked = await findMarkedComment(client, issue, key);
  return marked === undefined
    ? null
    : { ...(await readIssueComment(client, issue, marked.id)), key };
}

/**
 * Reads the reader rule's inputs for `issue`: Nibfin's marked `pending` and
 * `scope-request` comments (by REST, for `updated_at`), when `pending` was last
 * removed, and Nibfin's marked `repair` comment, parsed. `pendingComment` is the one
 * `currentCause` picks, or the `pending` comment (not current) when neither is.
 * `hasPendingLabel` is passed through as the caller read it.
 */
export async function readRepairInput(
  client: ActingClient,
  issue: IssueRef,
  hasPendingLabel: boolean,
): Promise<RepairInput> {
  const pending = await readCauseComment(client, issue, pendingCommentKey);
  const scope = await readCauseComment(client, issue, scopeRequestCommentKey);
  const lastUnlabeled = await readLastUnlabeled(client, issue, nibfinLabels.pending);
  const repair = await findMarkedComment(client, issue, repairCommentKey);
  const record = repair === undefined ? null : (parseRepairRecord(repair.body) ?? null);
  return {
    hasPendingLabel,
    pendingComment: currentCause([pending, scope], lastUnlabeled) ?? pending,
    lastUnlabeledPendingAt: lastUnlabeled,
    record,
  };
}

/**
 * A Job that failed before Core could report a cause (`reportJobFailed`). Not
 * temporary, so the repair stage hands it to the repair agent.
 */
export class JobFailedError extends Error {
  readonly code = "JOB_FAILED";
  readonly stage: string;

  constructor(stage: string) {
    super(
      `The \`${stage}\` Job failed before Nibfin could report a cause (checkout, ` +
        "image pull, container start or clean up); see the run log.",
    );
    this.name = "JobFailedError";
    this.stage = stage;
  }
}

/** The exit code that says a job failed for lack of memory: that of `SIGKILL`. */
export const memoryExit = 137;

/**
 * A Job that failed after the system ended one of its processes because the station's
 * memory budget ran out (Proposal R6.35). `failure` is the error the Job saw, the Job's
 * stage where only that is known, or the exit code of the Job's command where only the
 * Job log gets the message: that one asks nobody to remove `pending`, which a Job with no
 * Issue never has. Not temporary: the same budget would stop the stage again.
 */
export class MemoryExhaustedError extends Error {
  readonly code = "JOB_MEMORY_EXHAUSTED";

  constructor(failure: unknown) {
    const exited = typeof failure === "number";
    const named = typeof failure === "string";
    const seen = exited
      ? `The command exited ${failure}.`
      : named
        ? `The \`${failure}\` Job was ended by the system.`
        : `The Job's own error: ${describeFailure(failure)}`;
    super(
      "The station's memory budget ran out and the system ended a process of this " +
        "Job. Lower the station's concurrent jobs (`--jobs`) or raise its memory " +
        "budget (`--memory`) with `gh nibfin station add <claude|codex>`" +
        `${exited ? "" : ", then remove the \`pending\` label"}. ${seen}`,
      exited || named ? undefined : { cause: failure },
    );
    this.name = "MemoryExhaustedError";
  }
}

/**
 * A Job that failed while the Nibfin account's GitHub rate limit was exhausted
 * (checkout, image pull, container start or clean up). Temporary: the repair stage
 * removes `pending` and runs the stage again (Proposal R4.42).
 */
export class RateLimitedJobError extends Error {
  readonly code = "GITHUB_RATE_LIMITED";
  readonly stage: string;

  constructor(stage: string, limit: ExhaustedLimit) {
    super(
      `The \`${stage}\` run failed while the Nibfin account's GitHub ` +
        `\`${limit.resource}\` rate limit was exhausted; it resets at ` +
        `\`${limit.reset.toISOString()}\`; see the run log.`,
    );
    this.name = "RateLimitedJobError";
    this.stage = stage;
  }
}

/**
 * Asks a person once after a failure that Core may already have reported, such as
 * that of a failed Job (`stage` is the Job's stage). The labels are read first.
 *
 * 1. Not `repair` and `pending` is there: nothing; the standing stop's comment stays.
 *    For `repair` it goes on only while Nibfin's repair record covers the current
 *    cause comment as `repairing` `agent` (the repair has not done its step);
 *    otherwise nothing, so a late failure never undoes the repair's result. Under
 *    `amend` the Issue change is already applied and read back, and the route
 *    resumes the record to remove `pending`.
 * 2. The current cause comment (`currentCause`) names this run (`readCause`; a Scope
 *    comment only after a failed write): only `pending` is added, so Core's specific
 *    cause is never overwritten.
 * 3. Otherwise `requestPerson`, naming the repair stage for `repair`.
 *
 * Returns whether it wrote.
 */
export async function askPersonOnce(
  client: ActingClient,
  issue: IssueRef,
  error: unknown,
  url: string | undefined,
  stage?: string,
): Promise<boolean> {
  const { labels } = await readIssueRecord(client, issue);
  const hasPendingLabel = labels.includes(nibfinLabels.pending);
  const repair = stage === "repair";
  // Any other Job only acts without `pending`; a repair Job only with it.
  if (hasPendingLabel !== repair) {
    return false;
  }
  const input = await readRepairInput(client, issue, hasPendingLabel);
  if (repair) {
    const { record } = input;
    if (
      !recordApplies(input) ||
      record!.status !== "repairing" ||
      record!.action !== "agent"
    ) {
      return false;
    }
  }
  const comment = input.pendingComment;
  if (
    url !== undefined &&
    comment !== null &&
    isPendingCurrent(input) &&
    readCause(comment).run === url
  ) {
    await addPendingLabel(client, issue);
    return true;
  }
  await requestPerson(client, issue, error, url, repair ? "repair" : undefined);
  return true;
}

/**
 * Reports a failed route, finish or stage Job on its Issue (`askPersonOnce`), as
 * nibfin-host does. With `cause`, the original error the
 * caller saw (such as `STAGE_IMAGE_PULL_FAILED`) is the cause and keeps its code
 * (R1.14). Without it the cause is `GITHUB_RATE_LIMITED` when the Nibfin account's
 * GitHub rate limit is exhausted (`readExhaustedLimit`), so the repair stage runs the
 * stage again by itself, and `JOB_FAILED` otherwise. A `repair` Job skips that read: a
 * cause naming the repair stage never starts the repair stage again (R4.50). `run` is
 * the run reference the comment names. Returns whether it wrote.
 */
export async function reportJobFailed(
  client: ActingClient,
  issue: IssueRef,
  stage: string,
  cause: Error | undefined,
  run: string | undefined,
  log: (line: string) => void,
): Promise<boolean> {
  if (cause !== undefined) {
    return askPersonOnce(client, issue, cause, run, stage);
  }
  const limit =
    stage === "repair" ? undefined : await readExhaustedLimit(client, log);
  const error =
    limit === undefined
      ? new JobFailedError(stage)
      : new RateLimitedJobError(stage, limit);
  return askPersonOnce(client, issue, error, run, stage);
}
