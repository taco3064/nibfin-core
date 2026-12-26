import { tmpdir } from "node:os";
import {
  type ActingClient,
  type IssueRef,
  type Repo,
  upsertMarkedComment,
  reporting,
  type IssueSnapshot,
  readIssueSnapshot,
} from "../github/index.ts";
import { defaultStageDeps, issueOf, type StageDeps } from "./agent.ts";
import type { FinishContext, JobContext } from "./context.ts";
import { reviewCommentKey } from "./deliver-eligibility.ts";

import { StageError } from "./errors.ts";
import { coveredGitRunner, githubRemoteUrl, type GitRunner } from "./git.ts";
import {
  type NextAction,
  noNextAction,
  writeNextActionAfterFailure,
} from "./next.ts";
import type { Progress } from "./progress.ts";
import { type StageThread, threadsLine } from "./review-threads.ts";

/** The comment key of the report a blocked review or merge leaves on the Issue. */
export const reviewBlockedCommentKey = "review-blocked";

/** The comment key of the closing comment on a delivered Issue. */
export const deliveredCommentKey = "delivered";

/** What the review stage calls out to, beyond the harness; tests replace each. */
export interface ReviewDeps extends StageDeps {
  runGit: GitRunner;
  remoteUrl: (repo: Repo) => string;
  /** Where Core creates its own fetch repository, outside the workspace. */
  coreRepoParent: string;
}

export const defaultReviewDeps: ReviewDeps = {
  ...defaultStageDeps,
  runGit: coveredGitRunner,
  remoteUrl: githubRemoteUrl,
  coreRepoParent: tmpdir(),
};

/**
 * One review or finish Job: its context, client and dependencies. A finish Job's
 * context has no agent fields, and the Job runs no agent.
 */
export interface ReviewScope {
  readonly context: JobContext | FinishContext;
  readonly client: ActingClient;
  readonly deps: ReviewDeps;
  /** Whether the run changed GitHub or found a moved head (`client` is its client). */
  readonly progress: Progress;
}

export function issueName(scope: ReviewScope): string {
  const { repo, issue } = scope.context;
  return `${repo.owner}/${repo.repo}#${issue}`;
}

/** The pull request as an Issue reference, for its comments. */
export function pullTarget(scope: ReviewScope, number: number): IssueRef {
  return { ...scope.context.repo, number };
}

export const requestReviewFix: NextAction = { stage: "deliver", reason: "review" };

/**
 * A pending report that the Shape is wrong: no review, fix or merge runs under that
 * Shape; a Deliver run (any reason) removes `shaped` and hands the Issue to Shape.
 */
export const handBackToShape: NextAction = { stage: "deliver", reason: null };

/**
 * Writes the marked `review` comment on the pull request, recording `head` on its
 * `Reviewed head:` line and the version of the Shape the review read on its
 * `Reviewed Shape:` line, and asks for a Deliver `review` fix. `findings`, the review
 * threads it sends back, add a `Review threads:` line to that header, which shows
 * later whether the comment still asks for the fix.
 */
export async function sendBackToDeliver(
  scope: ReviewScope,
  pullNumber: number,
  head: string,
  shapeVersion: string,
  text: string,
  findings?: readonly StageThread[],
): Promise<NextAction> {
  const header = [`Reviewed head: ${head}`, `Reviewed Shape: ${shapeVersion}`];
  if (findings !== undefined) {
    header.push(threadsLine(findings));
  }
  const body = `${header.join("\n")}\n\n${text}`;
  const target = pullTarget(scope, pullNumber);
  const comment = await upsertMarkedComment(
    scope.client,
    target,
    reviewCommentKey,
    body,
    "pull-request",
  );
  scope.deps.log(`Review comment: ${comment.url}; requesting a review fix`);
  return requestReviewFix;
}

/**
 * The Issue as read now, for a step that goes on or ends quietly by it: one closed by
 * someone else during the Job throws `IssueClosedError` instead.
 */
export async function readOpenSnapshot(scope: ReviewScope): Promise<IssueSnapshot> {
  const { client, context } = scope;
  const snapshot = await readIssueSnapshot(client, context.repo, context.issue);
  client.issueGuard?.stopIfClosed(snapshot.issue.state);
  return snapshot;
}

/** Reports a blocked review or merge on the Issue and stops with `STAGE_BLOCKED`. */
export async function blockReview(
  scope: ReviewScope,
  title: string,
  reason: string,
): Promise<never> {
  const body = `The review is blocked (${title}).\n\n${reason}`;
  const issue = issueOf(scope.context);
  const key = reviewBlockedCommentKey;
  const blocked = (where: string) =>
    new StageError("STAGE_BLOCKED", `${title} returned blocked${where}:\n${reason}`);
  const comment = await reporting(blocked(""), () =>
    upsertMarkedComment(scope.client, issue, key, body));
  const { progressed } = scope.progress;
  const { log } = scope.deps;
  await writeNextActionAfterFailure(scope.context, noNextAction, progressed, log);
  throw blocked(` (${comment.url})`);
}
