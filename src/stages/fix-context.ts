import {
  type GitHubClient,
  readJobLog,
  readRunJobs,
  type Repo,
  type RequiredCheckResult,
  type WorkflowRunSummary,
} from "../github/index.ts";
import { describeNewBaseCommits, rebaseInstructions } from "./base-moved.ts";
import type { FixPointer } from "./deliver-eligibility.ts";
import type { Git } from "./git.ts";
import { fenced } from "./prompt.ts";
import { type StageThread, threadDetails } from "./review-threads.ts";

/** How many trailing lines of a failed job's log the Writer and Acceptor get. */
export const logTailLines = 200;

export interface FixContextOptions {
  client: GitHubClient;
  repo: Repo;
  /** Removes the token from log text. */
  redact: (text: string) => string;
  /** The workspace, with the branch checked out and `origin/<base>` fetched. */
  git: Git;
  base: string;
}

/**
 * The last `logTailLines` lines of GitHub Actions job `jobId`'s log, redacted and
 * fenced, or a note that the log is not available.
 */
export async function jobLogTail(
  client: GitHubClient,
  repo: Repo,
  redact: (text: string) => string,
  jobId: number,
): Promise<string> {
  const log = await readJobLog(client, repo, jobId);
  if (log === undefined) {
    return "The job log is not available.";
  }
  const lines = redact(log).split(/\r?\n/);
  if (lines.at(-1) === "") {
    lines.pop();
  }
  const tail = lines.slice(-logTailLines).join("\n");
  return `Last ${logTailLines} lines of the job log:\n\n${fenced(tail)}`;
}

function logTail(options: FixContextOptions, jobId: number): Promise<string> {
  return jobLogTail(options.client, options.repo, options.redact, jobId);
}

async function describeCheck(
  options: FixContextOptions,
  result: RequiredCheckResult,
): Promise<string> {
  const lines = [`### ${result.context}`, "", `URL: ${result.url ?? "(none)"}`, ""];
  const actionsJob =
    result.source === "check-run" &&
    result.appSlug === "github-actions" &&
    result.checkRunId !== undefined;
  if (actionsJob) {
    lines.push(await logTail(options, result.checkRunId!));
  } else {
    lines.push("Not a GitHub Actions job: read the result at its URL.");
  }
  return lines.join("\n");
}

async function describeRun(
  options: FixContextOptions,
  run: WorkflowRunSummary,
): Promise<string> {
  const parts = [`### ${run.name} (${run.path})`, "", `URL: ${run.url}`];
  const jobs = await readRunJobs(options.client, options.repo, run.id);
  for (const job of jobs.filter((candidate) => candidate.state === "failed")) {
    parts.push("", `#### Job ${job.name}`, "", `URL: ${job.url ?? "(none)"}`, "");
    parts.push(await logTail(options, job.id));
  }
  return parts.join("\n");
}

/**
 * The fix reason and what it points at, as the Writer and the Acceptor read it:
 * `ci-failure` → the failed checks with URLs (required ones, or any check on the head
 * when the base requires none), and the log tail of each
 * GitHub Actions job (other checks and statuses: URL only); `review` → the review
 * comment and the unresolved review threads in `threads`; `cd-failure` → the failed
 * CD runs that decided the fix (the Issue's own merge, or another Issue's fix on a
 * newer base head, #772), their merged PR and merge commit, with the log tails of
 * their failed jobs; `conflict` → the PR, what to do, and the commits of the base
 * the branch lacks with their pull requests. Log and thread text is redacted of the
 * token.
 */
export async function describeFix(
  options: FixContextOptions,
  fix: FixPointer,
  threads: readonly StageThread[] = [],
): Promise<string> {
  const parts = [`Reason: ${fix.reason}`];
  if (fix.reason === "ci-failure") {
    const allChecks = fix.pullRequest.ci?.basis === "all";
    const title = allChecks ? "Failed checks:" : "Failed required checks:";
    parts.push(`Pull request: ${fix.pullRequest.url}`, title);
    for (const result of fix.failed) {
      parts.push(await describeCheck(options, result));
    }
  } else if (fix.reason === "conflict") {
    parts.push(
      `Pull request: ${fix.pullRequest.url}`,
      `It conflicts with \`${options.base}\`. ${rebaseInstructions(options.base)}`,
      await describeNewBaseCommits(options),
    );
  } else if (fix.reason === "review") {
    parts.push(
      `Pull request: ${fix.pullRequest.url}`,
      `Review comment: ${fix.comment.url}`,
      fenced(options.redact(fix.comment.body)),
      threads.length === 0
        ? "No review thread is open."
        : `Unresolved review threads:\n\n${options.redact(threadDetails(threads))}`,
    );
  } else if (fix.failedOn === undefined) {
    parts.push("No merged pull request with a failed CD run was found.");
  } else {
    const { mergeCommitSha, pullRequestUrl } = fix.failedOn;
    parts.push(
      `Merged pull request: ${pullRequestUrl}`,
      `Merge commit: \`${mergeCommitSha}\``,
      "Failed CD runs:",
    );
    for (const run of fix.failed) {
      parts.push(await describeRun(options, run));
    }
  }
  return parts.join("\n\n");
}
