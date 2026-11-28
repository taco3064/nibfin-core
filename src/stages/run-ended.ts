// The second line of defense: the final `ended` job of a shared-runner run whose
// Job did not succeed (failed, cancelled, timed out or lost its runner) checks
// whether anything reported the run, and reports it when nothing did. It runs inside
// the Issue's concurrency group on a GitHub-hosted runner, decides from GitHub's state
// (R4.35), writes only through `askPersonOnce` and never dispatches a run.
import type { ActingClient, GitHubClient } from "../github/client.ts";
import { readIssueRecord } from "../github/issue-query.ts";
import { readJobLog, readRunJobs } from "../github/job-logs.ts";
import { nibfinRunTitle } from "../github/nibfin-workflows.ts";
import { rateLimitedInLog, readExhaustedLimit } from "../github/rate-limit.ts";
import { formatIssue, type IssueRef, type Repo } from "../github/repo.ts";
import { readNotStartedRuns } from "../github/workflow-dispatch.ts";
import { askPersonOnce, JobFailedError, RateLimitedJobError } from "./pending.ts";

/** How the Job of the ended run ended, as `needs.job.result` names it. */
export const endedResults = ["failure", "cancelled"] as const;
export type EndedResult = (typeof endedResults)[number];

/** The stages a shared-runner run of an Issue names in its title. */
const sharedRunnerStages = [
  "route",
  "scope",
  "shape",
  "deliver",
  "review",
  "finish",
  "repair",
] as const;

/** What `checkEndedRun` checks: the run's Issue and stage, and the run itself. */
export interface EndedRunInput {
  issue: IssueRef;
  /** The stage of the run, as the run's `stage` input names it. */
  stage: string;
  result: EndedResult;
  /** The execution repository the run belongs to. */
  runRepo: Repo;
  runId: number;
  /** This run's URL, as Core's `runUrl` builds it. */
  url: string | undefined;
}

/**
 * Whether a run of the Issue waits that is newer than this one: a not-started run
 * whose title is the shared runner's title for the Issue and a stage other than
 * `route` (for an ended `route` run, any stage). Inside the Issue's concurrency group
 * a newer run can only be queued, and it reads GitHub itself; a queued route run does
 * not supersede a failed stage, because it would stop on the same state.
 */
async function newerRunWaits(
  client: GitHubClient,
  { issue, stage, runRepo, runId }: EndedRunInput,
): Promise<boolean> {
  const titles = new Set(
    sharedRunnerStages
      .filter((other) => stage === "route" || other !== "route")
      .map((other) => nibfinRunTitle(issue, issue.number, other)),
  );
  const runs = await readNotStartedRuns(client, runRepo);
  return runs.some((run) => run.id !== runId && titles.has(run.title));
}

/** Whether a completed, failed job of this run's latest attempt logged the limit. */
async function loggedRateLimit(
  client: GitHubClient,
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
 * The cause of a run that ended without a report. A `repair` run always gets
 * `JOB_FAILED`: a cause naming the repair stage never starts the repair stage again
 * (R4.50), and only `JOB_FAILED` carries the amendment note under an `amend` record.
 * Otherwise a failed job's log that shows the account's rate limit makes it
 * `GITHUB_RATE_LIMITED`, with the limit while it is still exhausted, so the repair
 * stage runs the stage again even when the limit has reset since; anything else is
 * `JOB_FAILED` with the Job's result.
 */
async function causeOf(
  client: GitHubClient,
  input: EndedRunInput,
  log: (line: string) => void,
): Promise<Error> {
  const { stage, result, runRepo, runId } = input;
  if (stage !== "repair" && (await loggedRateLimit(client, runRepo, runId))) {
    return new RateLimitedJobError(stage, await readExhaustedLimit(client, log));
  }
  return new JobFailedError(stage, undefined, result);
}

/**
 * Checks the ended run from GitHub's state, in this order:
 *
 * 1. The Issue is closed, or has neither `scope` nor `request`: `left`.
 * 2. A newer run of the Issue waits (`newerRunWaits`): `left`.
 * 3. Otherwise `askPersonOnce` with the run's cause (`causeOf`): `reported` when it
 *    wrote, else `left`. With `pending` standing it writes nothing (also when a route
 *    Job died while it held the Issue's repair, so the cause comment and the record
 *    stay resumable), except for a `repair` run under a `repairing` `agent` or `amend`
 *    record (R4.50); when the current cause comment names this run it only adds the
 *    label. A comment of this run that is no longer current (a person removed
 *    `pending` and re-ran the run) is reported again, as `job-failed` does.
 *
 * It never dispatches a run, so a Job that keeps failing cannot loop.
 */
export async function checkEndedRun(
  client: ActingClient,
  input: EndedRunInput,
  log: (line: string) => void,
): Promise<"reported" | "left"> {
  const { issue, stage, url } = input;
  const name = formatIssue(issue);
  const { state, labels } = await readIssueRecord(client, issue);
  if (state !== "open" || !(labels.includes("scope") || labels.includes("request"))) {
    log(`${name}: closed or not scoped; the run needs no report`);
    return "left";
  }
  if (await newerRunWaits(client, input)) {
    log(`${name}: a newer run of the Issue waits; left to it`);
    return "left";
  }
  const cause = await causeOf(client, input, log);
  const wrote = await askPersonOnce(client, issue, cause, url, stage);
  log(wrote ? `Added pending to ${name}` : `${name}: Nibfin's stop stands; left as is`);
  return wrote ? "reported" : "left";
}
