// The two executions a stage gets (Proposal R3.78): the start of a stage, what its run
// or job says, and the one automatic rerun of a stage that failed, could not start or
// passed its limit. Only a second failure is returned as the stage's failure.
import { timeoutMinutesOf } from "../config/delivery.ts";
import {
  dispatchWorkflow,
  findDispatchedRun,
  GitHubError,
  readWorkflowRun,
  rerunFailedJobs,
  rerunWorkflowRun,
} from "../github/index.ts";
import { describeFailure } from "../stages/index.ts";
import type { VerifyStage } from "./line.ts";
import { lookAgainAtLimit, pastLimit, watchLimit } from "./limit.ts";
import { lookAgainIn, mark, type Pass, stageHistory } from "./pass.ts";
import type { Failure } from "./request.ts";
import { describeProgress, describeQueued, type Marks } from "./round.ts";

/** A run as GitHub shows it now. */
export type WorkflowRun = Awaited<ReturnType<typeof readWorkflowRun>>;

/** The recorded execution of a workflow stage, and the time it counts from. */
export interface Recorded extends Marks {
  runId: number;
  since: string;
}

const startFailed = "The start failed or could not be confirmed";
const requestRefused = "The Worker refused the request for the stage's job.";

/** The full wait limit, sent before a dispatch or rerun. */
const expect = (pass: Pass) => lookAgainIn(pass, timeoutMinutesOf(pass.step));

/** Records run `run` as the stage's execution. */
export async function recordRun(
  pass: Pass,
  run: { runId: number; htmlUrl: string | undefined },
  again?: "rerun" | "restart",
) {
  pass.runUrl = run.htmlUrl;
  const status = await mark(pass, {
    state: "pending",
    description: describeProgress(pass.step, run.runId, { again }),
    targetUrl: run.htmlUrl,
  });
  pass.log(`${pass.step.stage}: waiting for run ${run.runId}`);
  return status;
}

const find = (pass: Pass, since: string) => findDispatchedRun(
  pass.client, pass.repo, pass.step.workflow!, pass.branch, since);

/**
 * The run of a stage that was dispatched twice, the first time at `first` and the second
 * at `second`: one created since the second dispatch is that one's, also when an earlier
 * one exists.
 */
export async function lookUpStart(pass: Pass, first: string, second: string) {
  const early = await find(pass, first);
  if (early === undefined) {
    return undefined;
  }
  const late = await find(pass, second);
  return late === undefined
    ? { run: early, again: undefined }
    : { run: late, again: "restart" as const };
}

/** Dispatches the stage and gives its run; a run since `since` is taken as the one. */
async function dispatch(pass: Pass, since: string) {
  const { client, repo, branch, step } = pass;
  const sent = await dispatchWorkflow(client, repo, step.workflow!, branch, since);
  const run = sent.runId === undefined ? await find(pass, since) : sent;
  if (run?.runId === undefined) {
    const cause = new Error("GitHub gave no run id and lists no run of the dispatch");
    const operation = `dispatch ${step.workflow!}`;
    throw new GitHubError("GITHUB_WRITE_UNCONFIRMED", operation, cause);
  }
  return { runId: run.runId, htmlUrl: run.htmlUrl };
}

/** The failure of a stage neither of whose two starts gave a run. */
function notStarted(first: unknown[], second: unknown): Failure {
  const lost = first.length === 0 ? "; its error is in that verification job's log" : "";
  return {
    kind: "error",
    error: second,
    first: { text: `${startFailed}${lost}`, errors: first },
    second: {
      text: "The second start failed or could not be confirmed",
      errors: [second],
    },
  };
}

/**
 * Sends the second dispatch of the stage, whose first one was at `t1` and whose
 * `(restart): dispatching` status is of `t2`.
 */
async function secondStart(
  pass: Pass,
  { t1, t2 }: { t1: string; t2: string },
  firstErrors: unknown[],
): Promise<Failure | undefined> {
  await expect(pass);
  let sent: Awaited<ReturnType<typeof dispatch>>;
  try {
    sent = await dispatch(pass, t2);
  } catch (error) {
    let found: Awaited<ReturnType<typeof lookUpStart>>;
    try {
      found = await lookUpStart(pass, t1, t2);
    } catch (unread) {
      pass.log(describeFailure(unread));
      return notStarted(firstErrors, error);
    }
    if (found === undefined) {
      return notStarted(firstErrors, error);
    }
    await recordRun(pass, found.run, found.again);
    return undefined;
  }
  await recordRun(pass, sent, "restart");
  return undefined;
}

/**
 * Starts the current workflow stage, whose `dispatching` status was written at `since`:
 * a run dispatched since then is adopted, so a redo does not dispatch twice (R1.12).
 * A start that fails is tried once more.
 */
export async function launch(pass: Pass, since: string): Promise<Failure | undefined> {
  await expect(pass);
  let started: Awaited<ReturnType<typeof dispatch>>;
  try {
    started = await find(pass, since) ?? await dispatch(pass, since);
  } catch (error) {
    pass.log(describeFailure(error));
    // The first dispatch may have started a run after all.
    let found: Awaited<ReturnType<typeof find>>;
    try {
      found = await find(pass, since);
    } catch (unread) {
      return notStarted([error], unread);
    }
    if (found !== undefined) {
      await recordRun(pass, found);
      return undefined;
    }
    const status = await mark(pass, {
      state: "pending",
      description: describeProgress(pass.step, undefined, { again: "restart" }),
    });
    return secondStart(pass, { t1: since, t2: status.createdAt }, [error]);
  }
  await recordRun(pass, started);
  return undefined;
}

/** When the stage's first and second dispatch were recorded. */
export async function startTimes(pass: Pass, second: string) {
  const history = await stageHistory(pass);
  const first = history.findLast(({ progress }) =>
    progress.kind === "dispatching" && progress.again === undefined);
  return { t1: first?.createdAt ?? second, t2: second };
}

/** Goes on with a `(restart): dispatching` status of `since`, as after a crash. */
export async function resumeStart(
  pass: Pass,
  since: string,
): Promise<Failure | undefined> {
  const times = await startTimes(pass, since);
  let found: Awaited<ReturnType<typeof lookUpStart>>;
  try {
    found = await lookUpStart(pass, times.t1, times.t2);
  } catch (error) {
    // Nothing is dispatched without knowing whether it already was.
    return notStarted([], error);
  }
  if (found === undefined) {
    return secondStart(pass, times, []);
  }
  await expect(pass);
  await recordRun(pass, found.run, found.again);
  return undefined;
}

/** Whether a newer attempt of the run, or one still going, shows that a rerun started. */
const rerunStarted = async (pass: Pass, runId: number) => {
  const run = await readWorkflowRun(pass.client, pass.repo, runId);
  return run.attempt >= 2 || run.status !== "completed" || undefined;
};

/**
 * Reruns the failed jobs of the run that failed for the first time. A refused request is
 * followed by one rerun of all jobs, which covers a run without a failed job. An
 * unconfirmed one is recorded as a rerun: the limit ends it when it never starts.
 */
async function rerun(
  pass: Pass,
  runId: number,
  failure: Failure,
): Promise<Failure | undefined> {
  const { client, repo } = pass;
  await expect(pass);
  try {
    await rerunFailedJobs(client, repo, runId);
  } catch (error) {
    pass.log(describeFailure(error));
    const refused = error instanceof GitHubError &&
      error.code === "GITHUB_WRITE_REJECTED";
    const started = () => rerunStarted(pass, runId);
    if (refused && !await started().catch(() => undefined)) {
      try {
        await rerunWorkflowRun(client, repo, runId, started);
      } catch (again) {
        const second = { text: "The rerun was refused", errors: [error, again] };
        return { ...failure, second };
      }
    }
  }
  await recordRun(pass, { runId, htmlUrl: pass.runUrl }, "rerun");
  return undefined;
}

/**
 * The recorded run, read once more when the first read fails; an error of the second
 * read is returned.
 */
export async function readRecorded(
  pass: Pass,
  runId: number,
): Promise<{ run: WorkflowRun } | { error: unknown }> {
  const read = () => readWorkflowRun(pass.client, pass.repo, runId);
  try {
    return { run: await read().catch(read) };
  } catch (error) {
    pass.log(describeFailure(error));
    return { error };
  }
}

/**
 * Compares the run's attempt with the recorded execution, before anything is decided on
 * it: a newer attempt than the status knows is recorded first, and its limit counts from
 * there, so that nothing of the older execution is applied to it.
 */
export async function followAttempt(
  pass: Pass,
  run: WorkflowRun,
  recorded: Recorded,
): Promise<Recorded> {
  pass.runUrl = run.htmlUrl;
  if (run.attempt < 2 || recorded.again === "rerun") {
    return recorded;
  }
  const { runId } = recorded;
  const status = await recordRun(pass, { runId, htmlUrl: run.htmlUrl }, "rerun");
  return { runId, again: "rerun", since: status.createdAt };
}

/** Whether a rerun was asked for that GitHub does not show yet. */
export const rerunPending = (run: WorkflowRun, { again }: Recorded) =>
  again === "rerun" && run.attempt < 2;

/** The failure of a rerun that never started. */
export const neverStarted = (run: WorkflowRun): Failure => ({
  kind: "run",
  conclusion: run.conclusion,
  second: { text: "The rerun did not start within the limit" },
});

/** Whether the run's execution is the stage's second one. */
export const isSecond = (run: WorkflowRun, { again }: Recorded) =>
  run.attempt >= 2 || again !== undefined;

/**
 * Judges the recorded run: `passed`, the stage's failure, or `undefined` while an
 * execution of it is awaited.
 */
export async function judgeRun(
  pass: Pass,
  run: WorkflowRun,
  recorded: Recorded,
): Promise<Failure | "passed" | undefined> {
  if (rerunPending(run, recorded)) {
    if (pastLimit(pass, recorded.since)) {
      return neverStarted(run);
    }
    await lookAgainAtLimit(pass, recorded.since);
    return undefined;
  }
  if (run.status !== "completed") {
    await watchLimit(pass, recorded, recorded.since);
    return undefined;
  }
  if (run.conclusion === "success") {
    return "passed";
  }
  const failure: Failure = {
    kind: "run",
    conclusion: run.conclusion,
    attempt: run.attempt,
  };
  return isSecond(run, recorded) ? failure : rerun(pass, recorded.runId, failure);
}

/** A run that stays unreadable: rerun if it can be, else the stage failed twice. */
export async function rerunUnread(
  pass: Pass,
  { runId, again }: Recorded,
  error: unknown,
): Promise<Failure | undefined> {
  if (again !== undefined) {
    return { kind: "error", error };
  }
  await expect(pass);
  try {
    await rerunFailedJobs(pass.client, pass.repo, runId);
  } catch (refused) {
    return {
      kind: "error",
      error,
      first: { text: "The run could not be read", errors: [error] },
      second: { text: "The rerun could not be started", errors: [refused] },
    };
  }
  await recordRun(pass, { runId, htmlUrl: pass.runUrl }, "rerun");
  return undefined;
}

/** Judges the run a status of the current stage records. */
export async function followRun(
  pass: Pass,
  recorded: Recorded,
): Promise<Failure | "passed" | undefined> {
  const read = await readRecorded(pass, recorded.runId);
  if ("error" in read) {
    return rerunUnread(pass, recorded, read.error);
  }
  const current = await followAttempt(pass, read.run, recorded);
  return judgeRun(pass, read.run, current);
}

/** The wake of the current `run` stage's job. */
const stageWake = (pass: Pass): VerifyStage => ({
  stage: pass.step.stage as VerifyStage["stage"],
  target: pass.target,
  timeoutMinutes: timeoutMinutesOf(pass.step),
});

/**
 * Records the stage's job as queued. The wake comes first: the stage job cannot start
 * before this pass ends, and a pass that stops between the two still gets the job's
 * result. A repeated wake merges into the queued job (R1.12).
 */
async function queued(pass: Pass, again?: "rerun"): Promise<void> {
  const { stage } = stageWake(pass);
  await mark(pass, { state: "pending", description: describeQueued(stage, again) });
  pass.log(`${stage}: waiting for a free verification place`);
}

/**
 * Asks for the job of the current `run` stage; `again` says that it is its second
 * execution. A refused request for the first job is sent once more, as the second.
 */
export async function enqueue(
  pass: Pass,
  again?: "rerun",
): Promise<Failure | undefined> {
  const ask = () => pass.requestStage(stageWake(pass));
  const second = (error: unknown) =>
    ({ text: "The request for the second job was refused", errors: [error] });
  let execution = again;
  try {
    await ask();
  } catch (first) {
    pass.log(describeFailure(first));
    const refusal = { kind: "error" as const, lead: requestRefused };
    if (again !== undefined) {
      return { ...refusal, error: first, second: second(first) };
    }
    try {
      await ask();
    } catch (error) {
      return {
        ...refusal,
        error,
        first: { text: "The request for the job was refused", errors: [first] },
        second: { text: "The request for the job was refused", errors: [error] },
      };
    }
    execution = "rerun";
  }
  await queued(pass, execution);
  return undefined;
}

/** Whether the current `run` stage has used its second execution. */
export async function secondJobUsed(pass: Pass): Promise<boolean> {
  const history = await stageHistory(pass);
  const failed = history.flatMap(({ progress }) =>
    progress.kind === "failed" ? [progress.jobId] : []);
  const asked = history.findLast(({ progress }) => progress.kind === "queued");
  return new Set(failed).size >= 2 ||
    (asked?.progress.kind === "queued" && asked.progress.again === "rerun");
}

/** Asks for the second job of a `run` stage whose first one failed. */
export async function rerunJob(
  pass: Pass,
  failure: Failure,
): Promise<Failure | undefined> {
  try {
    await pass.requestStage(stageWake(pass));
  } catch (error) {
    pass.log(describeFailure(error));
    const second = {
      text: "The request for the second job was refused",
      errors: [error],
    };
    return { ...failure, second };
  }
  await queued(pass, "rerun");
  return undefined;
}
