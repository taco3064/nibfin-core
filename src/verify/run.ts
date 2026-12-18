// One pass of the verification job: it moves the repository's round as far as it can
// without waiting, then ends. A completed run's event or a new merge wakes the next job
// (Proposal R1.15). A round whose commit is no longer the head gives way to a round on
// the head (R3.64, R3.65). A stage is a workflow GitHub runs, or a command the Worker
// queues for a host, whose result the host writes on the target (R7.15). A stage that
// fails is run once more before its round fails (R3.78).
import { readDeliveryAt } from "../config/delivery.ts";
import {
  type ActingClient,
  findDispatchedRun,
  readBranchHead,
  readDefaultBranch,
  readOwnVerifyStatuses,
  readWorkflowRun,
  type Repo,
  type VerifyStatus,
} from "../github/index.ts";
import { describeFailure } from "../stages/index.ts";
import { executionLines } from "./executions.ts";
import { verificationLine } from "./line.ts";
import { cancel, pastLimit } from "./limit.ts";
import {
  type Base,
  mark,
  type Pass,
  type RequestLimit,
  type RequestStage,
  StatusUnwritten,
} from "./pass.ts";
import { type Failure, fileFailure, type StageRun } from "./request.ts";
import {
  enqueue,
  followAttempt,
  followRun,
  isSecond,
  judgeRun,
  launch,
  lookUpStart,
  neverStarted,
  readRecorded,
  recordRun,
  rerunJob,
  rerunPending,
  rerunUnread,
  resumeStart,
  secondJobUsed,
  startTimes,
} from "./rerun.ts";
import {
  describeProgress,
  describeResult,
  describeSuperseded,
  findRound,
  parseProgress,
  type Progress,
  type Round,
  stepName,
} from "./round.ts";

export type { RequestStage } from "./pass.ts";

/** Starts the current stage: a command is queued, a workflow is dispatched. */
async function begin(pass: Pass): Promise<Failure | undefined> {
  pass.runUrl = undefined;
  if (pass.step.run !== undefined) {
    return enqueue(pass);
  }
  // Recorded before the dispatch, so that a redone pass looks for its run first.
  const description = describeProgress(pass.step);
  const status = await mark(pass, { state: "pending", description });
  return launch(pass, status.createdAt);
}

/**
 * The runs the target's `run <id>` statuses name, one per stage in line order. A run
 * that cannot be read is kept without its commit when `lenient`.
 */
async function stageRuns(pass: Pass, lenient: boolean): Promise<StageRun[]> {
  const { client, repo, target, steps } = pass;
  const statuses = await readOwnVerifyStatuses(client, repo, target);
  const runs: StageRun[] = [];
  for (const { stage } of steps) {
    for (const status of statuses) {
      const progress = parseProgress(status.description);
      if (progress?.kind !== "run" || progress.stage !== stage) {
        continue;
      }
      const { runId } = progress;
      const read = readWorkflowRun(client, repo, runId);
      const run = await (lenient ? read.catch(() => undefined) : read);
      const url = run?.htmlUrl ?? status.targetUrl;
      runs.push({ stage, runId, url, headSha: run?.headSha });
      break;
    }
  }
  return runs;
}

/** Marks the target verified (R3.68), naming any stage that ran on another commit. */
async function succeed(pass: Pass): Promise<void> {
  const moved = (await stageRuns(pass, false))
    .filter(({ headSha }) => headSha !== pass.target)
    .map(({ stage, headSha }) => ` (${stage} ran on ${headSha!.slice(0, 7)})`);
  const stages = pass.steps.map(({ stage }) => stage).join(", ");
  await mark(pass, {
    state: "success",
    description: `verified: ${stages}${moved.join("")}`,
    targetUrl: pass.runUrl,
  });
  pass.log(`Verified ${pass.target}`);
}

/** The failure a host job's `failed` result is. */
const jobFailure = (
  { jobId, code, exit }: Extract<Progress, { kind: "failed" }>,
): Failure => ({ kind: "job", jobId, code, exit });

/**
 * Moves the round from its recorded progress. Returns the failure of a stage that
 * failed twice.
 */
async function advance(
  pass: Pass,
  progress: Progress | undefined,
  newest: VerifyStatus | undefined,
): Promise<Failure | undefined> {
  if (progress?.kind === "failed") {
    const failure = jobFailure(progress);
    return await secondJobUsed(pass) ? failure : rerunJob(pass, failure);
  }
  if (progress?.kind === "dispatching") {
    const since = newest!.createdAt;
    return progress.again === undefined
      ? launch(pass, since)
      : resumeStart(pass, since);
  }
  if (progress?.kind === "run") {
    pass.runUrl = newest!.targetUrl;
    const recorded = { ...progress, since: newest!.createdAt };
    const judged = await followRun(pass, recorded);
    if (judged !== "passed") {
      return judged;
    }
  } else if (progress?.kind === "queued") {
    // Its job left no result, as when the Worker stopped or dropped it, so it is
    // asked for again.
    return enqueue(pass, progress.again === undefined ? undefined : "rerun");
  } else if (progress?.kind !== "passed") {
    return begin(pass);
  }
  const next = pass.steps.at(pass.steps.indexOf(pass.step) + 1);
  if (next === undefined) {
    await succeed(pass);
    return undefined;
  }
  pass.step = next;
  return begin(pass);
}

/** Files the request, then marks the target failed, so a redo never loses it. */
async function end(pass: Pass, failure: Failure): Promise<void> {
  const { client, repo, target, step, log } = pass;
  const runs = await stageRuns(pass, true).catch(() => []);
  const executions = await executionLines(pass, failure);
  const { runUrl } = pass;
  const report = { target, step, failure, runUrl, runs, executions };
  const request = await fileFailure(client, repo, report, log);
  await mark(pass, {
    state: "failure",
    description: `${step.stage} ${stepName(step)} failed`,
    targetUrl: runUrl ?? request,
  });
  log(`Verification of ${target} failed at ${step.stage}`);
}

/**
 * Cancels the run of a round recorded as superseded, in case the pass that recorded it
 * stopped before its cancel. A deployment is never cancelled (R3.64).
 */
async function cancelSuperseded(
  base: Base,
  { target, newest }: { target: string; newest: VerifyStatus },
): Promise<void> {
  const { stage } = parseProgress(newest.description)!;
  if (stage === "deploy") {
    return;
  }
  // Only a workflow run is cancelled here: the Worker stops a host's stage job itself.
  const statuses = await readOwnVerifyStatuses(base.client, base.repo, target);
  for (const { description } of statuses) {
    const progress = parseProgress(description);
    if (progress?.kind === "run" && progress.stage === stage) {
      await cancel(base, progress.runId);
      return;
    }
  }
}

/** The run a `dispatching` stage behind the head turns out to have. */
async function startedRun(
  pass: Pass,
  progress: Extract<Progress, { kind: "dispatching" }>,
  since: string,
) {
  if (progress.again === undefined) {
    const { client, repo, branch, step } = pass;
    const run = await findDispatchedRun(client, repo, step.workflow!, branch, since);
    return run === undefined ? undefined : { run, again: undefined };
  }
  const { t1, t2 } = await startTimes(pass, since);
  return lookUpStart(pass, t1, t2);
}

/** What leaving a round finds: its end, or that it still is waited for. */
type Left = Failure | "left" | "deploying";

/** Where a round behind the head stands: it ended, or is left with `running` going. */
type Standing = Left | { running: number | undefined };

/**
 * What the recorded run of a declared stage says behind the head. A deployment goes on
 * like on the head; a `test` or `e2e` is not run a second time, as the merge would
 * interrupt it at once (R3.64).
 */
async function behind(
  pass: Pass,
  progress: Extract<Progress, { kind: "run" }>,
  since: string,
): Promise<Standing> {
  const deploy = pass.step.stage === "deploy";
  const last = pass.step === pass.steps.at(-1);
  const recorded = { ...progress, since };
  const read = await readRecorded(pass, progress.runId);
  if ("error" in read) {
    if (!deploy && progress.again === undefined) {
      return { running: progress.runId };
    }
    return await rerunUnread(pass, recorded, read.error) ?? "deploying";
  }
  const { run } = read;
  const current = await followAttempt(pass, run, recorded);
  if (deploy) {
    const judged = await judgeRun(pass, run, current);
    if (judged === undefined) {
      pass.log(`deploy: run ${progress.runId} finishes before the next round starts`);
      return "deploying";
    }
    if (judged !== "passed") {
      return judged;
    }
  } else if (rerunPending(run, current)) {
    return pastLimit(pass, current.since)
      ? neverStarted(run)
      : { running: progress.runId };
  } else if (run.status !== "completed") {
    return { running: progress.runId };
  } else if (run.conclusion !== "success") {
    return isSecond(run, current)
      ? { kind: "run", conclusion: run.conclusion, attempt: run.attempt }
      : { running: undefined };
  }
  if (last) {
    await succeed(pass);
    return "left";
  }
  return { running: undefined };
}

/** What the run of a stage the line no longer declares says behind the head. */
async function undeclared(
  pass: Pass,
  stage: string,
  runId: number,
): Promise<Standing> {
  const run = await readWorkflowRun(pass.client, pass.repo, runId);
  pass.runUrl = run.htmlUrl;
  if (run.status === "completed") {
    return { running: undefined };
  }
  if (stage === "deploy") {
    pass.log(`deploy: run ${runId} finishes before the next round starts`);
    return "deploying";
  }
  return { running: runId };
}

/**
 * Leaves the round of a target that is behind `head` (R3.64). A running `test` or
 * `e2e` is cancelled and a running `deploy` is waited for; no further stage starts.
 * A run or host job that had already ended still counts: a second failure fails the
 * round, and the last stage's success verifies the target. Otherwise the round is
 * recorded as superseded, which is neither a success nor a failure (R3.66, R3.68).
 */
async function leave(
  pass: Pass,
  newest: VerifyStatus,
  head: string,
): Promise<Left> {
  const { steps } = pass;
  let progress = parseProgress(newest.description);
  // A stage the line no longer declares has no step to judge or look a run up with.
  const declared = pass.step.stage === progress?.stage;
  const stage = progress?.stage ?? pass.step.stage;
  if (declared && progress?.kind === "failed" && await secondJobUsed(pass)) {
    return jobFailure(progress);
  }
  if (declared && progress?.kind === "passed" && pass.step === steps.at(-1)) {
    await succeed(pass);
    return "left";
  }
  let since = newest.createdAt;
  if (progress?.kind === "dispatching" && declared && pass.step.workflow !== undefined) {
    const found = await startedRun(pass, progress, since);
    if (found !== undefined) {
      // Recorded first, so that a redone pass knows which run to cancel.
      const { run, again } = found;
      since = (await recordRun(pass, run, again)).createdAt;
      progress = { stage: progress.stage, kind: "run", runId: run.runId, again };
    }
  }
  let standing: Standing = { running: undefined };
  if (progress?.kind === "run") {
    standing = declared
      ? await behind(pass, progress, since)
      : await undeclared(pass, stage, progress.runId);
  }
  if (typeof standing === "string" || "kind" in standing) {
    return standing;
  }
  // Written before the cancel, so that the cancelled run is never taken for a failure.
  await mark(pass, {
    state: "pending",
    description: describeSuperseded({ ...pass.step, stage }, head),
    targetUrl: pass.runUrl,
  });
  pass.log(`${pass.target} is superseded by ${head}`);
  if (standing.running !== undefined) {
    await cancel(pass, standing.running);
  }
  return "left";
}

/** The pass on `target`, at the stage `newest` names, else the first. */
function passAt(base: Base, target: string, newest?: VerifyStatus): Pass {
  const parsed = parseProgress(newest?.description ?? "");
  const at = base.steps.find(({ stage }) => stage === parsed?.stage);
  return {
    ...base,
    target,
    step: at ?? base.steps[0],
    // The link of a status the round restarts from belongs to no run of this pass.
    runUrl: at === undefined ? undefined : newest?.targetUrl,
  };
}

/**
 * Runs `work` on the round of `target` at `newest`, and ends it with a request when a
 * stage failed twice. An error on the way is looked at once more from the statuses as
 * they are then; a second one ends the round (Proposal R4.6).
 */
async function settle<T extends string | undefined>(
  base: Base,
  target: string,
  newest: VerifyStatus | undefined,
  work: (pass: Pass, newest: VerifyStatus | undefined) => Promise<T | Failure>,
): Promise<T | Failure> {
  let pass = passAt(base, target, newest);
  let outcome: T | Failure;
  try {
    try {
      outcome = await work(pass, newest);
    } catch (error) {
      if (error instanceof StatusUnwritten) {
        throw error;
      }
      base.log(describeFailure(error));
      try {
        const { client, repo } = base;
        const latest = (await readOwnVerifyStatuses(client, repo, target)).at(0);
        pass = passAt(base, target, latest);
        outcome = await work(pass, latest);
      } catch (again) {
        if (again instanceof StatusUnwritten) {
          throw again;
        }
        // The round has a target, so it ends with a request instead of stopping
        // silently.
        base.log(describeFailure(again));
        outcome = { kind: "error", error: again, outsideStage: true };
      }
    }
    if (typeof outcome === "object") {
      await end(pass, outcome);
    }
  } catch (error) {
    throw error instanceof StatusUnwritten ? error.cause : error;
  }
  return outcome;
}

/** The reason of the pass the Worker queues after it stopped a job past its limit. */
const timedOut = /^timed-out:(test|e2e):([0-9a-f]{7}):([0-9a-f-]{36})$/;

/**
 * Records the job the Worker stopped for its limit as failed, while the round still
 * waits for it: a result the host wrote before wins. A job whose result is already
 * recorded is ignored, also when `queued` is the newest status again: a redone pass
 * carries the same reason after it asked for the second job.
 */
async function recordTimeout(
  base: Base,
  { target, newest }: { target: string; newest: VerifyStatus },
  reason: string | undefined,
): Promise<VerifyStatus> {
  const [, stage, sha, jobId] = timedOut.exec(reason ?? "") ?? [];
  const progress = parseProgress(newest.description);
  if (progress?.kind !== "queued" || progress.stage !== stage ||
    !target.startsWith(sha)) {
    return newest;
  }
  const statuses = await readOwnVerifyStatuses(base.client, base.repo, target);
  const recorded = statuses.some(({ description }) => {
    const earlier = parseProgress(description);
    return (earlier?.kind === "passed" || earlier?.kind === "failed") &&
      earlier.jobId === jobId;
  });
  if (recorded) {
    return newest;
  }
  const code = "JOB_TIMED_OUT";
  const description = describeResult(progress.stage, { jobId, code });
  try {
    return await mark(passAt(base, target, newest), { state: "pending", description });
  } catch (error) {
    throw (error as StatusUnwritten).cause;
  }
}

/**
 * Moves `round` on. A round behind `head` is left or ends first, and then the round
 * on the head starts in the same pass (R3.65), unless a deployment is still running.
 */
async function move(
  base: Base,
  round: Exclude<Round, { kind: "done" }>,
  head: string,
  reason: string | undefined,
): Promise<void> {
  let newest = round.kind === "continue"
    ? await recordTimeout(base, round, reason)
    : undefined;
  if (round.kind === "new" && round.superseded !== undefined) {
    await cancelSuperseded(base, round.superseded);
  }
  if (round.kind === "continue" && round.behind) {
    const left = await settle(base, round.target, newest,
      (pass, latest) => leave(pass, latest!, head));
    if (left === "deploying") {
      return;
    }
    newest = undefined;
    base.log(`Verifying ${head}`);
  }
  await settle(base, head, newest, (pass, latest) => {
    const parsed = parseProgress(latest?.description ?? "");
    const progress = parsed?.stage === pass.step.stage ? parsed : undefined;
    return advance(pass, progress, latest);
  });
}

/** What a pass takes besides its repository; each has a default. */
export interface PassOptions {
  requestLimit?: RequestLimit;
  /** The reason of the job this pass runs for. */
  reason?: string;
  /** The time in epoch milliseconds. */
  now?: () => number;
}

/**
 * Runs one pass of the verification line of `repo`: nothing for a repository without a
 * line or a head that already has its result; otherwise the round starts, goes on or
 * gives way to one on the head.
 * It runs no agent (Proposal R3.69).
 */
export async function runVerification(
  client: ActingClient,
  repo: Repo,
  requestStage: RequestStage,
  log: (line: string) => void,
  { requestLimit = () => Promise.resolve(), reason, now = Date.now }: PassOptions = {},
): Promise<void> {
  const name = `${repo.owner}/${repo.repo}`;
  const branch = await readDefaultBranch(client, repo);
  const line = verificationLine(await readDeliveryAt(client, repo, branch));
  if ("skip" in line) {
    log(`${name}: no verification round, as ${line.skip}`);
    return;
  }
  const head = await readBranchHead(client, repo, branch);
  const round = await findRound(client, repo, head);
  if (round.kind === "done") {
    log(`${name}: ${round.target} already has the result ${round.state}`);
    return;
  }
  log(`${name}: verifying ${round.target}`);
  const { steps } = line;
  const base = {
    client, repo, branch, steps, requestStage, requestLimit, now, log,
  };
  await move(base, round, head, reason);
}
