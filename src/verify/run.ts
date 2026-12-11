// One pass of the verification job: it moves the repository's round as far as it can
// without waiting, then ends. A completed run's event or a new merge wakes the next job
// (Proposal R1.15). A round whose commit is no longer the head gives way to a round on
// the head (R3.64, R3.65). A stage is a workflow GitHub runs, or a command the Worker
// queues for a host, whose result the host writes on the target (R7.15).
import { readDeliveryAt } from "../config/delivery.ts";
import {
  type ActingClient,
  cancelWorkflowRun,
  dispatchWorkflow,
  findDispatchedRun,
  GitHubError,
  readBranchHead,
  readDefaultBranch,
  readOwnVerifyStatuses,
  readWorkflowRun,
  type Repo,
  type VerifyStatus,
  writeVerifyStatus,
} from "../github/index.ts";
import { describeFailure } from "../stages/index.ts";
import { type LineStep, verificationLine, type VerifyStage } from "./line.ts";
import { type Failure, fileFailure, type StageRun } from "./request.ts";
import {
  describeProgress,
  describeQueued,
  describeSuperseded,
  findRound,
  parseProgress,
  type Progress,
  type Round,
  stepName,
} from "./round.ts";

type Log = (line: string) => void;

/**
 * A status write that failed. It cannot be reported through the round itself, so the
 * job fails with its cause and the target keeps the status it has.
 */
class StatusUnwritten extends Error {
  constructor(cause: unknown) {
    super("The verification status could not be written", { cause });
  }
}

/** What every round of a pass shares. */
interface Base {
  client: ActingClient;
  repo: Repo;
  branch: string;
  steps: readonly LineStep[];
  /** Asks the Worker to queue the job of a `run` stage. */
  requestStage: RequestStage;
  log: Log;
}

/** The wake of one `run` stage's job, sent through the Worker. */
export type RequestStage = (stage: VerifyStage) => Promise<void>;

/** The round being moved: where, on what, and the stage it is at. */
interface Pass extends Base {
  target: string;
  step: LineStep;
  /** The page of the current stage's run, once it has one. */
  runUrl: string | undefined;
}

async function mark(
  pass: Pass,
  status: Parameters<typeof writeVerifyStatus>[3],
) {
  try {
    return await writeVerifyStatus(pass.client, pass.repo, pass.target, status);
  } catch (error) {
    throw new StatusUnwritten(error);
  }
}

/**
 * Starts the current stage, whose `dispatching` status was written at `since`: a run
 * dispatched since then is adopted, so a redo does not dispatch twice (R1.12).
 */
async function launch(pass: Pass, since: string): Promise<void> {
  const { client, repo, branch, step } = pass;
  const workflow = step.workflow!;
  const find = () => findDispatchedRun(client, repo, workflow, branch, since);
  let run: { runId: number | undefined; htmlUrl: string | undefined } | undefined =
    await find();
  if (run === undefined) {
    run = await dispatchWorkflow(client, repo, workflow, branch, since);
    if (run.runId === undefined) {
      run = await find();
    }
  }
  if (run?.runId === undefined) {
    const cause = new Error("GitHub gave no run id and lists no run of the dispatch");
    const operation = `dispatch ${workflow}`;
    throw new GitHubError("GITHUB_WRITE_UNCONFIRMED", operation, cause);
  }
  pass.runUrl = run.htmlUrl;
  await mark(pass, {
    state: "pending",
    description: describeProgress(step, run.runId),
    targetUrl: run.htmlUrl,
  });
  pass.log(`${step.stage}: waiting for run ${run.runId} of ${workflow}`);
}

/**
 * Asks for the job of the current `run` stage, then records it as queued. The wake
 * comes first: the stage job cannot start before this pass ends, and a pass that stops
 * between the two still gets the job's result. A repeated wake merges into the queued
 * job (R1.12).
 */
async function enqueue(pass: Pass): Promise<void> {
  const stage = pass.step.stage as VerifyStage["stage"];
  await pass.requestStage({ stage, target: pass.target });
  await mark(pass, { state: "pending", description: describeQueued(stage) });
  pass.log(`${stage}: waiting for a free verification place`);
}

/** Starts the current stage: a command is queued, a workflow is dispatched. */
async function begin(pass: Pass): Promise<void> {
  pass.runUrl = undefined;
  if (pass.step.run !== undefined) {
    await enqueue(pass);
    return;
  }
  // Recorded before the dispatch, so that a redone pass looks for its run first.
  const description = describeProgress(pass.step);
  const status = await mark(pass, { state: "pending", description });
  await launch(pass, status.createdAt);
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

/**
 * Moves the round from its recorded progress. Returns the failure of a stage whose run
 * did not succeed.
 */
async function advance(
  pass: Pass,
  progress: Progress | undefined,
  since: string | undefined,
): Promise<Failure | undefined> {
  if (progress?.kind === "failed") {
    const { jobId, code, exit } = progress;
    return { kind: "job", jobId, code, exit };
  }
  if (progress?.kind === "dispatching") {
    await launch(pass, since!);
    return undefined;
  }
  if (progress?.kind === "run") {
    const run = await readWorkflowRun(pass.client, pass.repo, progress.runId);
    pass.runUrl = run.htmlUrl;
    if (run.status !== "completed") {
      pass.log(`${pass.step.stage}: run ${progress.runId} is not completed yet`);
      return undefined;
    }
    if (run.conclusion !== "success") {
      return { kind: "run", conclusion: run.conclusion };
    }
  } else if (progress?.kind !== "passed") {
    // Also a `queued` stage: its job left no result, as when the Worker stopped or
    // dropped it, so it is asked for again.
    await begin(pass);
    return undefined;
  }
  const next = pass.steps.at(pass.steps.indexOf(pass.step) + 1);
  if (next === undefined) {
    await succeed(pass);
    return undefined;
  }
  pass.step = next;
  await begin(pass);
  return undefined;
}

/** Files the request, then marks the target failed, so a redo never loses it. */
async function end(pass: Pass, failure: Failure): Promise<void> {
  const { client, repo, target, step, runUrl, log } = pass;
  const runs = await stageRuns(pass, true).catch(() => []);
  const report = { target, step, failure, runUrl, runs };
  const request = await fileFailure(client, repo, report, log);
  await mark(pass, {
    state: "failure",
    description: `${step.stage} ${stepName(step)} failed`,
    targetUrl: runUrl ?? request,
  });
  log(`Verification of ${target} failed at ${step.stage}`);
}

/**
 * Cancels run `runId` of a superseded round. A cancel that fails is only logged: the
 * run's result no longer counts, so the round on the head starts anyway.
 */
async function cancel(base: Base, runId: number): Promise<void> {
  try {
    await cancelWorkflowRun(base.client, base.repo, runId);
    base.log(`Cancelled run ${runId}, or it had already completed`);
  } catch (error) {
    base.log(`Run ${runId} was not cancelled: ${describeFailure(error)}`);
  }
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

/**
 * Leaves the round of a target that is behind `head` (R3.64). A running `test` or
 * `e2e` is cancelled and a running `deploy` is waited for; no further stage starts.
 * A run or host job that had already ended still counts: a failure fails the round, and
 * the last stage's success verifies the target. Otherwise the round is recorded as
 * superseded, which is neither a success nor a failure (R3.66, R3.68).
 */
async function leave(
  pass: Pass,
  newest: VerifyStatus,
  head: string,
): Promise<Failure | "left" | "deploying"> {
  const { client, repo, branch, steps } = pass;
  const progress = parseProgress(newest.description);
  // A stage the line no longer declares has no step to judge or look a run up with.
  const declared = pass.step.stage === progress?.stage;
  const stage = progress?.stage ?? pass.step.stage;
  let runId = progress?.kind === "run" ? progress.runId : undefined;
  if (declared && progress?.kind === "failed") {
    const { jobId, code, exit } = progress;
    return { kind: "job", jobId, code, exit };
  }
  if (declared && progress?.kind === "passed" && pass.step === steps.at(-1)) {
    await succeed(pass);
    return "left";
  }
  const { workflow } = pass.step;
  if (progress?.kind === "dispatching" && declared && workflow !== undefined) {
    const since = newest.createdAt;
    const found = await findDispatchedRun(client, repo, workflow, branch, since);
    if (found !== undefined) {
      runId = found.runId;
      pass.runUrl = found.htmlUrl;
      // Recorded first, so that a redone pass knows which run to cancel.
      await mark(pass, {
        state: "pending",
        description: describeProgress(pass.step, runId),
        targetUrl: found.htmlUrl,
      });
    }
  }
  let running: number | undefined;
  if (runId !== undefined) {
    const run = await readWorkflowRun(client, repo, runId);
    pass.runUrl = run.htmlUrl;
    if (run.status !== "completed") {
      if (stage === "deploy") {
        pass.log(`deploy: run ${runId} finishes before the round on ${head} starts`);
        return "deploying";
      }
      running = runId;
    } else if (declared && run.conclusion !== "success") {
      return { kind: "run", conclusion: run.conclusion };
    } else if (declared && pass.step === steps.at(-1)) {
      await succeed(pass);
      return "left";
    }
  }
  // Written before the cancel, so that the cancelled run is never taken for a failure.
  await mark(pass, {
    state: "pending",
    description: describeSuperseded({ ...pass.step, stage }, head),
    targetUrl: pass.runUrl,
  });
  pass.log(`${pass.target} is superseded by ${head}`);
  if (running !== undefined) {
    await cancel(pass, running);
  }
  return "left";
}

/**
 * Runs `work` on the round of `pass`. A failed stage, or an error on the way, ends
 * that round with a request.
 */
async function settle<T extends string | undefined>(
  pass: Pass,
  work: () => Promise<T | Failure>,
): Promise<T | Failure> {
  let outcome: T | Failure;
  try {
    try {
      outcome = await work();
    } catch (error) {
      if (error instanceof StatusUnwritten) {
        throw error;
      }
      // The round has a target, so it ends with a request instead of stopping
      // silently (Proposal R4.6).
      pass.log(describeFailure(error));
      outcome = { kind: "error", error };
    }
    if (typeof outcome === "object") {
      await end(pass, outcome);
    }
  } catch (error) {
    throw error instanceof StatusUnwritten ? error.cause : error;
  }
  return outcome;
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
 * Moves `round` on. A round behind `head` is left or ends first, and then the round
 * on the head starts in the same pass (R3.65), unless a deployment is still running.
 */
async function move(
  base: Base,
  round: Exclude<Round, { kind: "done" }>,
  head: string,
): Promise<void> {
  let newest = round.kind === "continue" ? round.newest : undefined;
  if (round.kind === "new" && round.superseded !== undefined) {
    await cancelSuperseded(base, round.superseded);
  }
  if (round.kind === "continue" && round.behind) {
    const old = passAt(base, round.target, round.newest);
    const left = await settle(old, () => leave(old, round.newest, head));
    if (left === "deploying") {
      return;
    }
    newest = undefined;
    base.log(`Verifying ${head}`);
  }
  const pass = passAt(base, head, newest);
  const parsed = parseProgress(newest?.description ?? "");
  const progress = parsed?.stage === pass.step.stage ? parsed : undefined;
  await settle(pass, () => advance(pass, progress, newest?.createdAt));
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
  log: Log,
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
  const base = { client, repo, branch, steps: line.steps, requestStage, log };
  await move(base, round, head);
}
