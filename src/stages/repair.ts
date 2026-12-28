// The repair stage, deterministic part (#777, Proposal R4.40–R4.52): it runs inside
// the `nibfin route --issue` job for an Issue with `pending`, reads the code of the
// comment that explains the stop and clears the causes that need no person.
import { setTimeout as sleepFor } from "node:timers/promises";
import {
  type ActingClient,
  deriveStage,
  freshReads,
  type IssueRef,
  type IssueSnapshot,
  nibfinLabels,
  readIssueSnapshot,
  setLabels,
  upsertMarkedComment,
  type WorkflowRunSummary,
} from "../github/index.ts";
import {
  type FixFirstCode,
  isFixFirstCode,
  type PendingCause,
  readCause,
  readPendingMessage,
} from "./cause-format.ts";
import {
  configInvalidCode,
  pendingCommentKey,
  readRepairInput,
  type RepairInput,
  usageLimitCode,
} from "./pending.ts";
import {
  automaticSteps,
  formatRepairRecord,
  isPendingCurrent,
  maxAutomaticReruns,
  pendingDigest,
  recordApplies,
  type RepairAction,
  repairCommentKey,
  type RepairState,
  type RepairStatus,
  type RepairText,
} from "./repair-record.ts";
import { StageError } from "./errors.ts";
import { categoryOf } from "./repair-roles.ts";
import { keepChoice } from "./choice.ts";
import { unconfirmed } from "./shape-wrong.ts";
import { configFileName } from "../config/file-name.ts";

/** The comment that explains the current stop (`currentCause`), as REST reads it. */
export interface PendingComment {
  /** Its marker key: `pending` or `scope-request`. */
  key: string;
  id: number;
  body: string;
  url: string;
  updatedAt: string;
  /** `pendingDigest(body)`. */
  digest: string;
}

/**
 * Why the repair stage runs: `new` decides for the current stop (`pending` is `null`
 * when no Nibfin comment explaining it was written since `pending` was last removed);
 * `resume` continues the `repairing` record that covers it. `record` is the Issue's
 * latest record, whichever stop it covers (its `handled` list carries over).
 */
export interface RepairNeed {
  kind: "new" | "resume";
  pending: PendingComment | null;
  record: RepairState | null;
}

/** The need a `RepairInput` gives, as `readRepairNeed` documents it. */
function needOf(input: RepairInput): RepairNeed | null {
  const { pendingComment: comment, record } = input;
  const pending =
    comment !== null && isPendingCurrent(input)
      ? { ...comment, digest: pendingDigest(comment.body) }
      : null;
  if (pending !== null && readCause(pending).fromRepair) {
    return null;
  }
  if (recordApplies(input)) {
    return record!.status === "repairing" ? { kind: "resume", pending, record } : null;
  }
  return { kind: "new", pending, record };
}

/**
 * The repair need of an Issue whose derived stage is `ineligible (pending)`:
 * `null` (nothing to do) when the current cause comment names the repair stage
 * (R4.50) or a record covers it that is not `repairing`; `resume` when a `repairing`
 * record covers it; `new` otherwise. It reads the marked `pending` and
 * `scope-request` comments (by REST, for `updated_at`), the Issue's events and the
 * marked `repair` comment (`readRepairInput`).
 */
export async function readRepairNeed(
  client: ActingClient,
  issue: IssueRef,
): Promise<RepairNeed | null> {
  return needOf(await readRepairInput(client, issue, true));
}

/**
 * For the route of an Issue with `pending` while `.nibfin/settings.json` is invalid:
 * whether the stop is a current `CONFIG_INVALID` cause that the code alone decides (not
 * from a failed repair stage, and needing no `resume`). `tolerated` carries the repair
 * need (`null` when a record already covers the stop); `null` means not tolerated.
 */
export async function readConfigInvalidRepair(
  client: ActingClient,
  issue: IssueRef,
): Promise<{ need: RepairNeed | null } | null> {
  const input = await readRepairInput(client, issue, true);
  const { pendingComment: comment } = input;
  if (comment === null || !isPendingCurrent(input)) {
    return null;
  }
  const cause = readCause(comment);
  if (cause.code !== configInvalidCode || cause.fromRepair) {
    return null;
  }
  const need = needOf(input);
  return need?.kind === "resume" ? null : { need };
}

/**
 * How long a usage-limit wait may last, counted from the Job's start; a reset further
 * away becomes advice to a person instead of a job held open.
 */
export const jobLimitMinutes = 330;

/** A usage-limit wait ends one minute after the reported reset. */
const resetMarginMs = 60_000;

/** The clock of the repair stage; tests replace it. */
export interface RepairClock {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** When this Job's process started (epoch ms). */
  jobStart: number;
}

export const systemClock: RepairClock = {
  now: () => Date.now(),
  sleep: (ms) => sleepFor(ms),
  jobStart: Math.round(performance.timeOrigin),
};

/**
 * What `runRepair` ended with: `released` (`pending` removed, the route dispatches
 * once more), `advised` (the record holds advice, `pending` stays), `agent` (the
 * repair agent has its record and runs in a repair Job) or `stopped` (nothing more
 * to write now: the state changed during the wait, or a CI or CD rerun is still
 * running).
 */
export type RepairOutcome = "released" | "advised" | "agent" | "stopped";

/** A dispatch plan of the repair stage, as the route's `planDispatch` gives it. */
export type RepairDispatchPlan = { kind: "none" } | { kind: "ready"; assignee: number };

/** How the route dispatches the repair agent for the Issue (#778). */
export interface RepairDispatcher {
  /** Plans the `repair` dispatch. */
  plan: () => RepairDispatchPlan;
  dispatch: (assignee: number) => Promise<void>;
}

const temporaryCategory = "external temporary problem";
const usageCategory = "external temporary problem (provider usage limit)";
const unknownCategory = "not classified";

interface Decision {
  status: RepairStatus;
  action: RepairAction;
  handled: readonly string[];
  reset?: string;
  text: Omit<RepairText, "evidence">;
}

const keepPending = "Nothing; `pending` stays.";

function advice(
  category: string,
  handled: readonly string[],
  reason: string,
  next: string,
  done = keepPending,
  details?: string,
): Decision {
  return {
    status: "needs-person",
    action: "advice",
    handled,
    text: {
      category,
      reason,
      done,
      advice: next,
      ...(details === undefined ? {} : { details }),
    },
  };
}

/**
 * `text` in a fenced `text` block whose fence is longer than any run of backticks in
 * it, so the text can neither close the fence nor add lines outside it.
 */
function fencedText(text: string): string {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(Math.max(3, longest + 1));
  return [`${fence}text`, text, fence].join("\n");
}

/**
 * Core's diagnosis of a stop, quoted from the `pending` comment's fence, never from a
 * `scope-request` comment's text; without that fence it points to the run.
 */
function quotedDiagnosis(pending: PendingComment): string {
  const message =
    pending.key === pendingCommentKey ? readPendingMessage(pending.body) : undefined;
  const link = `[the \`${pending.key}\` comment](${pending.url})`;
  return message === undefined
    ? `Core's diagnosis is not quoted here; it is in the log of the run linked ` +
        `from ${link}.`
    : `Core's diagnosis from ${link}:\n\n${fencedText(message)}`;
}

/**
 * The advice for a project image that could not be built (R7.22): a person fixes the
 * cause, and nothing is retried by itself.
 */
function imageBuildFailed(
  number: number,
  pending: PendingComment,
  handled: readonly string[],
): Decision {
  return advice(
    categoryOf("F"),
    handled,
    "The image of `.nibfin/Containerfile` could not be built.",
    "Fix `.nibfin/Containerfile` on the default branch, or the cause Core's " +
      "diagnosis below names, then remove `pending` with " +
      `\`gh nibfin resume ${number}\` (or remove the \`pending\` label).`,
    keepPending,
    quotedDiagnosis(pending),
  );
}

/**
 * The advice for a station that could not start the protection of the Claude login
 * (R6.42). The repair agent needs the same protection, so the code decides it, and
 * nothing is retried by itself.
 */
function loginProtectionFailed(
  number: number,
  pending: PendingComment,
  handled: readonly string[],
): Decision {
  return advice(
    categoryOf("F"),
    handled,
    "This station could not start the protection of the Claude login, so the job " +
      "stopped.",
    "Update Podman and the station's system (`gh nibfin upgrade` updates Nibfin), or " +
      "run the Issue on another station. If the repository has a " +
      "`.nibfin/Containerfile`, check whether it changes system libraries. Then " +
      `remove \`pending\` with \`gh nibfin resume ${number}\`.`,
    keepPending,
    quotedDiagnosis(pending),
  );
}

/**
 * The advice for an invalid `.nibfin/settings.json` (R4.46, R7.2). Core refuses every
 * agent Job of the repository while the file stays invalid, the repair agent's too, so
 * the code decides it. `.nibfin/Containerfile` is a settings file too, so the advice
 * names the file the diagnosis is about.
 */
function configInvalid(
  number: number,
  pending: PendingComment,
  handled: readonly string[],
): Decision {
  const message =
    pending.key === pendingCommentKey ? readPendingMessage(pending.body) : undefined;
  const settingsFile = message?.startsWith(".nibfin/Containerfile ") === true
    ? ".nibfin/Containerfile"
    : configFileName;
  return advice(
    categoryOf("F"),
    handled,
    `\`${settingsFile}\` is invalid, so Core refuses every agent Job of this ` +
      "repository, the repair agent's included.",
    `Fix \`${settingsFile}\` on the default branch as Core's diagnosis below says, ` +
      `then remove \`pending\` with \`gh nibfin resume ${number}\` ` +
      "(or remove the `pending` label).",
    keepPending,
    quotedDiagnosis(pending),
  );
}

/** The advice for each code whose cause a person has to fix first. */
const fixFirstAdvice: Record<
  FixFirstCode,
  (number: number, pending: PendingComment, handled: readonly string[]) => Decision
> = {
  CONFIG_INVALID: configInvalid,
  STAGE_IMAGE_BUILD_FAILED: imageBuildFailed,
  AGENT_LOGIN_PROTECTION_FAILED: loginProtectionFailed,
};

/** A reset Nibfin can wait for: ISO 8601 UTC, within this Job's time limit. */
function waitableReset(reset: string | undefined, clock: RepairClock): boolean {
  const iso = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
  if (reset === undefined || !iso.test(reset) || Number.isNaN(Date.parse(reset))) {
    return false;
  }
  return Date.parse(reset) + resetMarginMs <= clock.jobStart + jobLimitMinutes * 60_000;
}

function usageLimit(
  cause: PendingCause,
  handled: readonly string[],
  clock: RepairClock,
): Decision {
  const { reset } = cause;
  if (waitableReset(reset, clock)) {
    return {
      status: "repairing",
      action: "wait",
      handled: [...handled, usageLimitCode],
      reset,
      text: {
        category: usageCategory,
        reason: `The provider's usage limit was reached; it resets at \`${reset}\`.`,
        done:
          `Nibfin is waiting in its route Job until \`${reset}\` plus one minute, ` +
          "then removes `pending` and dispatches the stage again.",
        advice:
          "None needed. To stop the wait, add `pause` or remove `pending` yourself.",
      },
    };
  }
  if (reset === undefined) {
    return advice(
      usageCategory,
      handled,
      "The provider's usage limit was reached; the CLI did not report when it resets.",
      "Remove the `pending` label after the provider's usage limit resets.",
    );
  }
  return advice(
    usageCategory,
    handled,
    `The provider's usage limit was reached; it resets at \`${reset}\`, which ` +
      "Nibfin cannot wait for inside one Job.",
    `Remove the \`pending\` label after \`${reset}\`.`,
  );
}

/** Which automatic rerun of its cause a step is, as a record says it. */
export const rerunCount = (step: number) =>
  `(automatic rerun ${step} of ${maxAutomaticReruns})`;

/** The `- Done:` line of a `retry` record: the stage is dispatched again. */
export const redispatchDone = (step: number) =>
  "Nibfin removes `pending` and dispatches the stage GitHub's current state calls " +
  `for ${rerunCount(step)}.`;

/** The stop goes to the repair agent (#778). */
const toAgent = "agent";

/**
 * The decision order of the repair stage for a new stop (README "Repair stage"): what
 * the code cannot decide goes to the repair agent (R4.40).
 */
function decide(
  number: number,
  pending: PendingComment | null,
  handled: readonly string[],
  clock: RepairClock,
): Decision | typeof toAgent {
  if (pending === null) {
    return advice(
      unknownCategory,
      handled,
      "No Nibfin comment explaining the stop was written since `pending` was last " +
        "removed.",
      "There is no comment to read for this stop. When you want Nibfin to go on, " +
        `remove the \`pending\` label or run \`gh nibfin resume ${number}\`.`,
    );
  }
  const cause = readCause(pending);
  const { code } = cause;
  if (code === undefined) {
    return toAgent;
  }
  // Before any `handled` check, so a second stop gets the same advice (R4.47).
  if (isFixFirstCode(code)) {
    return fixFirstAdvice[code](number, pending, handled);
  }
  if (code === usageLimitCode && handled.includes(code)) {
    return advice(
      usageCategory,
      handled,
      `This Issue stopped for \`${code}\` a second time.`,
      `This is the second stop for \`${code}\`; check the cause in the \`pending\` ` +
        "comment and its run, then remove the `pending` label.",
      "Nothing; a second stop for the same code is not handled automatically, so " +
        "`pending` stays.",
    );
  }
  if (code === usageLimitCode) {
    return usageLimit(cause, handled, clock);
  }
  // Once a temporary code used its reruns, the agent writes options or advice
  // (R4.42, R4.47). Its failed step is Nibfin's own stage Job, so a dispatch reruns it.
  if (cause.temporary && automaticSteps(handled, code) < maxAutomaticReruns) {
    const next = [...handled, code];
    return {
      status: "repairing",
      action: "retry",
      handled: next,
      text: {
        category: temporaryCategory,
        reason:
          `The stop for \`${code}\` looks temporary (network, GitHub or a ` +
          "single agent run).",
        done: redispatchDone(automaticSteps(next, code)),
        advice:
          `None needed. Further stops for \`${code}\` are rerun automatically until ` +
          `${maxAutomaticReruns} reruns are used; then \`pending\` stays for a person.`,
      },
    };
  }
  return toAgent;
}

/** The record's evidence of the stop: its code, cause comment (by key) and run. */
export function pendingEvidence(pending: PendingComment | null): string {
  if (pending === null) {
    return "no Nibfin comment explaining the stop since `pending` was last removed";
  }
  const { code, run } = readCause(pending);
  const link = `[the \`${pending.key}\` comment](${pending.url})`;
  return `code \`${code ?? "none"}\`, ${link}${run === undefined ? "" : `, run ${run}`}`;
}

/** Removes `pending`, confirmed by the read-back labels (W2). */
export async function release(
  client: ActingClient,
  issue: IssueRef,
): Promise<RepairOutcome> {
  const labels = await setLabels(client, issue, { remove: [nibfinLabels.pending] });
  if (labels.includes(nibfinLabels.pending)) {
    throw unconfirmed("remove pending", "The read-back labels still have pending");
  }
  return "released";
}

/**
 * Sleeps until one minute after `reset`, then re-reads GitHub: it continues to W2 only
 * while the Issue still derives `ineligible (pending)` and its `repairing` record
 * still covers the same cause comment (`digest`); otherwise it stops unwritten.
 */
async function waitAndRelease(
  client: ActingClient,
  issue: IssueRef,
  reset: string,
  digest: string,
  clock: RepairClock,
  log: (line: string) => void,
): Promise<RepairOutcome> {
  const name = `${issue.owner}/${issue.repo}#${issue.number}`;
  const until = Date.parse(reset) + resetMarginMs;
  const left = Math.max(0, until - clock.now());
  log(`${name}: repair: waiting ${Math.ceil(left / 1000)}s for the usage limit reset`);
  await clock.sleep(left);
  freshReads(client);
  const snapshot = await readIssueSnapshot(client, issue, issue.number);
  client.issueGuard?.stopIfClosed(snapshot.issue.state);
  const stage = deriveStage(snapshot);
  const need =
    stage.stage === "ineligible" && stage.reason === "pending"
      ? await readRepairNeed(client, issue)
      : null;
  if (need?.kind !== "resume" || need.pending?.digest !== digest) {
    log(`${name}: repair: the Issue changed during the wait; nothing more to do`);
    return "stopped";
  }
  return release(client, issue);
}

/** The record of a stop handed to the repair agent (#778), written before dispatch. */
function agentDecision(handled: readonly string[]): Decision {
  return {
    status: "repairing",
    action: "agent",
    handled,
    text: {
      category: "being classified",
      reason: "Nibfin's repair agent is looking at this stop.",
      done: "Dispatched the repair agent.",
      advice: "None needed while it works. To stop it, add `pause` or remove `pending`.",
    },
  };
}

const noHost = (handled: readonly string[]) =>
  advice(
    unknownCategory,
    handled,
    "No Nibfin station of an Assignee can run the repair agent.",
    "Read the latest Nibfin comment on this Issue, fix what it names, then remove " +
      "the `pending` label; or add a provider on an Assignee's Nibfin station " +
      "with `gh nibfin station add claude`, then remove `pending` to have " +
      "the repair agent look at the next stop.",
  );

/**
 * A stop for the repair agent: the dispatch is planned before any record is written,
 * so a record `repairing agent` exists only when a repair job will be sent. `none` →
 * advice; `ready` → W1, then the dispatch.
 */
async function handToAgent(
  client: ActingClient,
  issue: IssueRef,
  need: RepairNeed,
  dispatcher: RepairDispatcher,
  log: (line: string) => void,
): Promise<RepairOutcome> {
  const name = `${issue.owner}/${issue.repo}#${issue.number}`;
  const handled = need.record?.handled ?? [];
  const plan = dispatcher.plan();
  const decision = plan.kind === "none" ? noHost(handled) : agentDecision(handled);
  await writeRecord(client, issue, need, decision);
  log(`${name}: repair: ${decision.text.category}, ${decision.action}`);
  if (plan.kind === "none") {
    return "advised";
  }
  await dispatcher.dispatch(plan.assignee);
  return "agent";
}

/**
 * W1: upserts the record of `decision` for the need's stop. When it replaces an
 * options record, a decision on it not stored yet is saved first (`keepChoice`,
 * #779), so a stop between the removal of `pending` and the next Shape run does not
 * lose the choice.
 */
async function writeRecord(
  client: ActingClient,
  issue: IssueRef,
  need: RepairNeed,
  decision: Decision,
): Promise<RepairState> {
  const { pending } = need;
  if (need.record?.action === "options") {
    await keepChoice(client, issue);
  }
  const state: RepairState = {
    for: pending?.digest ?? pendingDigest(""),
    status: decision.status,
    action: decision.action,
    handled: decision.handled,
    ...(decision.reset === undefined ? {} : { reset: decision.reset }),
  };
  const body = formatRepairRecord(state, {
    ...decision.text,
    evidence: pendingEvidence(pending),
  });
  await upsertMarkedComment(client, issue, repairCommentKey, body);
  return state;
}

/**
 * Resumes a record `repairing agent`: the repair job for this stop ended without a
 * result (or was never queued), since the Worker runs one job per Issue at a time. It
 * is not dispatched again, and `STAGE_REPAIR_ENDED` makes the route end the stop as
 * R4.50 says.
 */
function resumeAgent(): never {
  throw new StageError(
    "STAGE_REPAIR_ENDED",
    "The repair Job for this stop ended without a result, so the repair agent's " +
      "step was not completed.",
  );
}

/**
 * The CD runs of the current branch's merged pull request: the newest push run per
 * workflow of its merge commit, Nibfin's own excluded. None under after-merge
 * verification, which reads no CD.
 */
export function mergedCdRuns(snapshot: IssueSnapshot): WorkflowRunSummary[] {
  const merged = snapshot.branches.current.pullRequests.find((pull) => pull.merged);
  return merged?.cd?.runs ?? [];
}

/**
 * Resumes a record `repairing rerun`: while a required check of the Issue's open pull
 * request or a CD run of its merged one is still pending, the completion wake of that
 * run resumes it again; otherwise `pending` is removed.
 */
async function resumeRerun(
  client: ActingClient,
  issue: IssueRef,
  name: string,
  log: (line: string) => void,
): Promise<RepairOutcome> {
  const snapshot = await readIssueSnapshot(client, issue, issue.number);
  const open = snapshot.pullRequests.find((pull) => pull.state === "open");
  const running = open?.ci?.results.some((result) => result.state === "pending");
  if (running === true) {
    log(`${name}: repair: the re-run CI of ${open!.url} is still running`);
    return "stopped";
  }
  const deploying = mergedCdRuns(snapshot).find((run) => run.state === "pending");
  if (deploying !== undefined) {
    log(`${name}: repair: the re-run CD run ${deploying.url} is still running`);
    return "stopped";
  }
  return release(client, issue);
}

/**
 * Runs the repair stage for `need`. A new stop is decided in order: no current
 * cause comment → advice (`not classified`); `CONFIG_INVALID` (an invalid
 * `.nibfin/settings.json` or `.nibfin/Containerfile`, first or second stop) → advice
 * with Core's quoted diagnosis (`configInvalid`); `STAGE_IMAGE_BUILD_FAILED` (first or
 * second stop) → advice with the same quote; `AGENT_LOGIN_PROTECTION_FAILED` → advice
 * with the same quote (`loginProtectionFailed`); a second `AGENT_USAGE_LIMIT` →
 * advice (R4.47); `AGENT_USAGE_LIMIT` → wait when its reset is ISO 8601 UTC and one
 * minute after it lies within `jobLimitMinutes` of the Job's start, else advice
 * (R4.43); the temporary sentence for a code with fewer than `maxAutomaticReruns`
 * automatic steps → retry (R4.42); anything else (no code, a temporary code that used
 * its reruns, any other code) → the repair agent (#778, `handToAgent`). It writes the
 * record (W1), then for `retry` removes `pending` (W2) and for `wait` sleeps,
 * re-reads and removes it. `resume`
 * skips W1: `retry` and `amend` (the Issue change is already applied and read back)
 * release, `wait` waits for the time left, `rerun` releases once CI and CD completed,
 * and `agent` fails with `STAGE_REPAIR_ENDED`.
 */
export async function runRepair(
  client: ActingClient,
  issue: IssueRef,
  need: RepairNeed,
  clock: RepairClock,
  log: (line: string) => void,
  dispatcher: RepairDispatcher,
): Promise<RepairOutcome> {
  const name = `${issue.owner}/${issue.repo}#${issue.number}`;
  if (need.kind === "resume") {
    const record = need.record!;
    const digest = need.pending!.digest;
    log(`${name}: repair: resuming ${record.action}`);
    switch (record.action) {
      case "wait":
        return waitAndRelease(client, issue, record.reset!, digest, clock, log);
      case "agent":
        return resumeAgent();
      case "rerun":
        return resumeRerun(client, issue, name, log);
      default:
        return release(client, issue);
    }
  }
  const decision = decide(issue.number, need.pending, need.record?.handled ?? [], clock);
  if (decision === toAgent) {
    return handToAgent(client, issue, need, dispatcher, log);
  }
  const state = await writeRecord(client, issue, need, decision);
  log(`${name}: repair: ${decision.text.category}, ${decision.action}`);
  if (decision.action === "advice") {
    return "advised";
  }
  if (decision.action === "wait") {
    return waitAndRelease(client, issue, decision.reset!, state.for, clock, log);
  }
  return release(client, issue);
}
