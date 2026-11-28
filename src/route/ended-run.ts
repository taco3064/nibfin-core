// The second line of defense: a route run woken because one of the Issue's
// shared-runner runs ended unsuccessfully checks, inside the Issue's concurrency
// group, whether anything reported that run, and reports it when nothing did. Events
// only wake the Issue; this check decides from GitHub's state (R4.35).
import {
  type ActingClient,
  type IssueRef,
  nibfinLabels,
  parseStageRunTitle,
  rateLimitedInLog,
  readExhaustedLimit,
  readIssueRecord,
  readJobLog,
  readRun,
  readRunJobs,
  readRunsSince,
  type Repo,
  runState,
  type StageRunStage,
  type StageRunTitle,
  type WorkflowRunDetail,
} from "../github/index.ts";
import { readRepairNeed } from "../stages/index.ts";
import {
  askPersonOnce,
  JobFailedError,
  RateLimitedJobError,
  readCause,
  readRepairInput,
  runUrl,
} from "../stages/pending.ts";
import { isPendingCurrent } from "../stages/repair-record.ts";
import { sharedRunnerWorkflow } from "./dispatch.ts";

/** The workflow file of the shared runner, as GitHub names a run's `path`. */
const sharedRunnerPath = `.github/workflows/${sharedRunnerWorkflow}`;

/** What the route does after the check: run the Issue's normal route, or nothing. */
export type EndedRunResult = "route" | "done";

const sameRepo = (a: Repo, b: Repo) =>
  a.owner.toLowerCase() === b.owner.toLowerCase() &&
  a.repo.toLowerCase() === b.repo.toLowerCase();

/** The run's Issue and stage when it is a shared-runner run of `issue`. */
function runOf(
  run: { path: string; title: string },
  issue: IssueRef,
): StageRunTitle | undefined {
  const parsed =
    run.path === sharedRunnerPath ? parseStageRunTitle(run.title) : undefined;
  return parsed !== undefined &&
    parsed.issue === issue.number &&
    sameRepo(parsed.repo, issue)
    ? parsed
    : undefined;
}

/**
 * Whether a run of the Issue newer than `ended` exists, other than this route run:
 * a later attempt of the same run, or a run with a larger id whose stage is not
 * `route` (for an ended `route` run, any stage). Inside the concurrency group no such
 * run is in progress; a queued or finished one reads GitHub itself.
 */
async function isSuperseded(
  client: ActingClient,
  issue: IssueRef,
  runRepo: Repo,
  ended: WorkflowRunDetail,
  stage: StageRunStage,
  ownRunId: number | undefined,
): Promise<boolean> {
  const runs = await readRunsSince(client, runRepo, ended.createdAt);
  return runs.some((run) => {
    const other = runOf(run, issue);
    if (other === undefined || run.id === ownRunId) {
      return false;
    }
    if (run.id === ended.id) {
      return run.attempt > ended.attempt;
    }
    return run.id > ended.id && (stage === "route" || other.stage !== "route");
  });
}

/** Whether a failed job of the run logged the account's primary rate limit. */
async function loggedRateLimit(
  client: ActingClient,
  runRepo: Repo,
  runId: number,
): Promise<boolean> {
  const jobs = await readRunJobs(client, runRepo, runId);
  for (const job of jobs.filter((item) => item.state === "failed")) {
    const text = await readJobLog(client, runRepo, job.id);
    if (text !== undefined && rateLimitedInLog(text)) {
      return true;
    }
  }
  return false;
}

/**
 * The cause of a run that ended without a report. `failure` or `timed_out`: a failed
 * job's log that shows the rate limit is `GITHUB_RATE_LIMITED`, with the limit while
 * it is still exhausted. `startup_failure` has no jobs, so only a limit that is still
 * exhausted makes it `GITHUB_RATE_LIMITED`. Anything else (`cancelled`, `stale`, a log
 * without the limit) is `JOB_FAILED` with the conclusion.
 */
async function causeOf(
  client: ActingClient,
  runRepo: Repo,
  run: WorkflowRunDetail,
  stage: StageRunStage,
  log: (line: string) => void,
): Promise<Error> {
  const conclusion = run.conclusion!;
  if (conclusion === "failure" || conclusion === "timed_out") {
    if (await loggedRateLimit(client, runRepo, run.id)) {
      return new RateLimitedJobError(stage, await readExhaustedLimit(client, log));
    }
  } else if (conclusion === "startup_failure") {
    const limit = await readExhaustedLimit(client, log);
    if (limit !== undefined) {
      return new RateLimitedJobError(stage, limit);
    }
  }
  return new JobFailedError(stage, false, conclusion);
}

/**
 * Checks the ended shared-runner run `endedRunId` of `issue` from GitHub's state, in
 * this order (`ownRunId` is this route run, never counted as newer):
 *
 * 0. The run is not a shared-runner run of the Issue (its `path` and title): `done`.
 * 1. The Issue is closed, or has neither `scope` nor `request`: `done`.
 * 2. The run has not completed, or it succeeded: `done`.
 * 3. A newer run of the Issue supersedes it (`isSuperseded`): `done`.
 * 4. It is a `route` run, `pending` stands and the repair stage has work
 *    (`readRepairNeed`): `route`. The route run that held the repair was killed; the
 *    Issue's normal route continues it, and the check writes nothing, so the cause
 *    comment and the record that covers it stay as they are.
 * 5. The cause comment names the run but `pending` was removed after it: `done`, a
 *    person already acted.
 * 6. Otherwise `askPersonOnce` with the run's cause (`causeOf`), then `done`: with
 *    `pending` standing it writes nothing (except for a `repair` run whose record is
 *    still `repairing` `agent` or `amend`, R4.50), and when the current cause comment
 *    names the run it only adds the label.
 */
export async function checkEndedRun(
  client: ActingClient,
  issue: IssueRef,
  runRepo: Repo,
  endedRunId: number,
  ownRunId: number | undefined,
  log: (line: string) => void,
): Promise<EndedRunResult> {
  const name = `${issue.owner}/${issue.repo}#${issue.number}`;
  const run = await readRun(client, runRepo, endedRunId);
  const ended = runOf(run, issue);
  if (ended === undefined) {
    log(`${name}: run ${endedRunId} is not a shared-runner run of this Issue; ignored`);
    return "done";
  }
  const record = await readIssueRecord(client, issue);
  const { labels } = record;
  const scoped = labels.includes("scope") || labels.includes("request");
  if (record.state !== "open" || !scoped) {
    log(`${name}: closed or not scoped; run ${endedRunId} needs no report`);
    return "done";
  }
  if (runState(run.status, run.conclusion) !== "failed") {
    log(`${name}: run ${endedRunId} has not failed; nothing to do`);
    return "done";
  }
  if (await isSuperseded(client, issue, runRepo, run, ended.stage, ownRunId)) {
    log(`${name}: a newer run supersedes run ${endedRunId}; nothing to do`);
    return "done";
  }
  const hasPending = labels.includes(nibfinLabels.pending);
  const heldRepair =
    ended.stage === "route" &&
    hasPending &&
    (await readRepairNeed(client, issue)) !== null;
  if (heldRepair) {
    log(`${name}: run ${endedRunId} ended while the repair stage had work; continuing`);
    return "route";
  }
  const url = runUrl(runRepo, endedRunId)!;
  const input = await readRepairInput(client, issue, hasPending);
  const comment = input.pendingComment;
  if (comment !== null && readCause(comment).run === url && !isPendingCurrent(input)) {
    log(`${name}: run ${endedRunId} was reported and pending removed since; done`);
    return "done";
  }
  const cause = await causeOf(client, runRepo, run, ended.stage, log);
  const wrote = await askPersonOnce(client, issue, cause, url, ended.stage);
  log(
    wrote
      ? `Added pending to ${name} for run ${endedRunId}`
      : `${name}: run ${endedRunId} is already reported; left as it is`,
  );
  return "done";
}
