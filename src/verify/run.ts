// One pass of the verification job: it moves the repository's round as far as it can
// without waiting, then ends. A completed run's event wakes the next job (Proposal
// R1.15).
import { readDeliveryAt } from "../config/delivery.ts";
import {
  type ActingClient,
  dispatchWorkflow,
  findDispatchedRun,
  GitHubError,
  readBranchHead,
  readDefaultBranch,
  readOwnVerifyStatuses,
  readWorkflowRun,
  type Repo,
  writeVerifyStatus,
} from "../github/index.ts";
import { describeFailure } from "../stages/index.ts";
import { type LineStep, workflowLine } from "./line.ts";
import { type Failure, fileFailure, type StageRun } from "./request.ts";
import {
  describeProgress,
  findRound,
  parseProgress,
  type Progress,
  type Round,
  shortFile,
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

/** The round being moved: where, on what, and the stage it is at. */
interface Pass {
  client: ActingClient;
  repo: Repo;
  branch: string;
  steps: readonly LineStep[];
  target: string;
  log: Log;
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
  const find = () => findDispatchedRun(client, repo, step.workflow, branch, since);
  let run: { runId: number | undefined; htmlUrl: string | undefined } | undefined =
    await find();
  if (run === undefined) {
    run = await dispatchWorkflow(client, repo, step.workflow, branch, since);
    if (run.runId === undefined) {
      run = await find();
    }
  }
  if (run?.runId === undefined) {
    const cause = new Error("GitHub gave no run id and lists no run of the dispatch");
    const operation = `dispatch ${step.workflow}`;
    throw new GitHubError("GITHUB_WRITE_UNCONFIRMED", operation, cause);
  }
  pass.runUrl = run.htmlUrl;
  await mark(pass, {
    state: "pending",
    description: describeProgress(step, run.runId),
    targetUrl: run.htmlUrl,
  });
  pass.log(`${step.stage}: waiting for run ${run.runId} of ${step.workflow}`);
}

/** Records that the current stage is about to be dispatched, then starts it. */
async function begin(pass: Pass): Promise<void> {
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
  if (progress?.kind === "dispatching") {
    await launch(pass, since!);
    return undefined;
  }
  if (progress === undefined) {
    await begin(pass);
    return undefined;
  }
  const run = await readWorkflowRun(pass.client, pass.repo, progress.runId);
  pass.runUrl = run.htmlUrl;
  if (run.status !== "completed") {
    pass.log(`${pass.step.stage}: run ${progress.runId} is not completed yet`);
    return undefined;
  }
  if (run.conclusion !== "success") {
    return { kind: "run", conclusion: run.conclusion };
  }
  const next = pass.steps.at(pass.steps.indexOf(pass.step) + 1);
  if (next === undefined) {
    await succeed(pass);
    return undefined;
  }
  pass.step = next;
  pass.runUrl = undefined;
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
    description: `${step.stage} ${shortFile(step.workflow)} failed`,
    targetUrl: runUrl ?? request,
  });
  log(`Verification of ${target} failed at ${step.stage}`);
}

/** The pass over `round`, at the stage its pending status names, else the first. */
async function move(
  base: Omit<Pass, "target" | "step" | "runUrl">,
  round: Exclude<Round, { kind: "done" }>,
): Promise<void> {
  const newest = round.kind === "continue" ? round.newest : undefined;
  const parsed = parseProgress(newest?.description ?? "");
  const at = base.steps.find(({ stage }) => stage === parsed?.stage);
  const progress = at === undefined ? undefined : parsed;
  const pass: Pass = {
    ...base,
    target: round.target,
    step: at ?? base.steps[0],
    // The link of a status the round restarts from belongs to no run of this pass.
    runUrl: progress === undefined ? undefined : newest?.targetUrl,
  };
  let failure: Failure | undefined;
  try {
    try {
      failure = await advance(pass, progress, newest?.createdAt);
    } catch (error) {
      if (error instanceof StatusUnwritten) {
        throw error;
      }
      // The round has a target, so it ends with a request instead of stopping
      // silently (Proposal R4.6).
      base.log(describeFailure(error));
      failure = { kind: "error", error };
    }
    if (failure !== undefined) {
      await end(pass, failure);
    }
  } catch (error) {
    throw error instanceof StatusUnwritten ? error.cause : error;
  }
}

/**
 * Runs one pass of the verification line of `repo`: nothing for a repository without a
 * line or a head that already has its result; otherwise the round starts or goes on.
 * It runs no agent (Proposal R3.69).
 */
export async function runVerification(
  client: ActingClient,
  repo: Repo,
  log: Log,
): Promise<void> {
  const name = `${repo.owner}/${repo.repo}`;
  const branch = await readDefaultBranch(client, repo);
  const line = workflowLine(await readDeliveryAt(client, repo, branch));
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
  await move({ client, repo, branch, steps: line.steps, log }, round);
}
