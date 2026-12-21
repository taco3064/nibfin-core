import {
  allowedMergeMethods,
  type DeliveryMode,
  deriveStage,
  freshReads,
  GitHubError,
  IssueClosedError,
  logGiveUp,
  maxRetries,
  type MergeMethod,
  mergePullRequest,
  type MergeResult,
  type PullRequestDetail,
  type PullRequestState,
  readApprovalCount,
  readBranchHead,
  readMergeRules,
  readMergeSettings,
  readPullRequest,
  readReviewThreads,
  responseMessage,
  retryCause,
  waitToRetry,
} from "../github/index.ts";
import { issueOf } from "./agent.ts";
import { continueMerged } from "./closing.ts";
import { isAgentContext, type JobContext } from "./context.ts";
import { describeStage } from "./deliver-eligibility.ts";
import { type NextAction, noNextAction } from "./next.ts";
import { declaredChecks, failureText, recheckCombined } from "./review-checks.ts";
import {
  blockReview,
  handBackToShape,
  readOpenSnapshot,
  type ReviewScope,
  sendBackToDeliver,
} from "./review-scope.ts";
import { fenced } from "./prompt.ts";
import {
  findingsOf,
  readThreads,
  resolveAnswered,
  threadList,
} from "./review-threads.ts";
import { missingApprovals, writeApprovalWait } from "./review-wait.ts";
import { readPendingReport } from "./shape-wrong.ts";

const mergeTitle = "Merge";

/** GitHub's wording when a change to `.github/workflows/` needs that permission. */
function isWorkflowsRejection(message: string): boolean {
  return /\bworkflows?\b/i.test(message) && /\b(permission|scope)\b/i.test(message);
}

const workflowsReason = (message: string) =>
  "GitHub rejected the merge: the pull request changes `.github/workflows/` and " +
  `Nibfin's token lacks the workflows permission.\n\n${message}`;

const rebaseText = (base: string, message: string) =>
  `Rebase onto \`${base}\` and resolve conflicts: ${message}`;

const outOfDateReason = (pull: PullRequestState, head: string, message: string) =>
  `GitHub did not merge ${pull.url} at ${head} because the head is behind ` +
  `\`${pull.baseRef}\` and the repository requires branches to be up to date ` +
  `before merging: ${message}\n\nThe pull request has no conflict, so Nibfin does ` +
  'not send it back to Deliver. Turn off "Require branches to be up to date before ' +
  'merging", or update the branch yourself, then remove `pending`.';

const computingReason = (pull: PullRequestState, head: string, message: string) =>
  `GitHub did not merge ${pull.url} at ${head}: ${message}\n\nGitHub was still ` +
  "computing whether the pull request conflicts with the base. Remove `pending` " +
  "to check again.";

/**
 * The ruleset requirements that can keep a pull request `blocked`, with the current
 * approvals. Classic branch protection needs Administration to read, so when no
 * readable rule explains it the message says so.
 */
export async function describeBlocked(scope: ReviewScope, pull: PullRequestState) {
  const { client, context } = scope;
  const rules = await readMergeRules(client, context.repo, pull.baseRef);
  const approvals = await readApprovalCount(client, context.repo, pull.number);
  const resolution = rules.pullRequest.some((rule) => rule.threadResolution);
  const threads = resolution
    ? await readReviewThreads(client, context.repo, pull.number)
    : [];
  const open = threads
    .filter((thread) => !thread.isResolved)
    .map((thread) => thread.comments[0].url);
  const lines: string[] = [];
  for (const rule of rules.pullRequest) {
    if (rule.requiredApprovals > approvals) {
      lines.push(
        `A ruleset requires ${rule.requiredApprovals} approving review(s); ` +
          `the pull request has ${approvals}.`,
      );
    }
    if (rule.codeOwnerReview) {
      lines.push("A ruleset requires a review from a code owner.");
    }
    if (rule.lastPushApproval) {
      lines.push("A ruleset requires approval of the most recent push.");
    }
    if (rule.threadResolution && open.length > 0) {
      lines.push(
        "A ruleset requires every review thread to be resolved. Unresolved: " +
          `${open.join(", ")}.`,
      );
    }
  }
  const intro =
    `GitHub reports pull request ${pull.url} as blocked (\`mergeable_state: ` +
    `blocked\`) at ${pull.headSha}.`;
  if (lines.length === 0) {
    return (
      `${intro} No ruleset requirement Nibfin can read explains it; classic branch ` +
      "protection (such as required approvals) is not readable without " +
      "Administration. Check the pull request's merge box."
    );
  }
  const list = lines.map((line) => `- ${line}`).join("\n");
  return `${intro} Requirements that may be unmet:\n\n${list}`;
}

/** The first method the repository settings and the base's rulesets both allow. */
async function chooseMethod(scope: ReviewScope, base: string) {
  const { client, context } = scope;
  const settings = await readMergeSettings(client, context.repo);
  const rules = await readMergeRules(client, context.repo, base);
  const methods = allowedMergeMethods(settings, rules);
  if (methods === undefined) {
    return blockReview(
      scope,
      mergeTitle,
      "The repository's merge settings are not readable with Nibfin's token, so no " +
        "merge method can be chosen.",
    );
  }
  const method = methods.at(0);
  if (method === undefined) {
    return blockReview(
      scope,
      mergeTitle,
      "No merge method is allowed by both the repository settings and the rulesets " +
        `of \`${base}\`.`,
    );
  }
  return method;
}

/**
 * One merge attempt: GitHub's answer (a merge also carries the commit the base
 * pointed to right before it), or the `GitHubError` it failed with.
 */
type Attempt =
  | Exclude<MergeResult, { outcome: "merged" }>
  | (Extract<MergeResult, { outcome: "merged" }> & { baseBefore: string })
  | { outcome: "error"; error: unknown };

/**
 * Reads the base head, freshly, then sends the merge. A failed base read is not a
 * merge attempt: it goes to the review stage's failure path (`pending`).
 */
async function attemptMerge(
  scope: ReviewScope,
  pull: PullRequestState,
  head: string,
  method: MergeMethod,
): Promise<Attempt> {
  const { client, context } = scope;
  freshReads(client);
  const baseBefore = await readBranchHead(client, context.repo, pull.baseRef);
  const request = { number: pull.number, sha: head, method };
  try {
    const result = await mergePullRequest(client, context.repo, request);
    if (result.outcome !== "merged") {
      return result;
    }
    const commit = result.mergeCommitSha ?? "(unknown)";
    scope.deps.log(`Merged ${pull.url} at ${head} (${method}) as ${commit}`);
    return { ...result, baseBefore };
  } catch (error) {
    // Nothing was sent: the Issue was closed, so no further attempt either.
    if (error instanceof IssueClosedError) {
      throw error;
    }
    return { outcome: "error", error };
  }
}

/**
 * Why an attempt failed, for the retry's Job-log line: the kind only (HTTP status,
 * rate-limit kind, `no response`), never GitHub's message.
 */
function attemptCause(attempt: Exclude<Attempt, { outcome: "merged" }>): string {
  switch (attempt.outcome) {
    case "head-changed":
      return "HTTP 409";
    case "not-mergeable":
      return "HTTP 405";
    case "error":
      return retryCause(attempt.error);
  }
}

/**
 * The re-check before a merge attempt: a stop, or the pull request and the delivery
 * mode as read now.
 */
type Recheck =
  | { next: NextAction }
  | { detail: PullRequestDetail; delivery: DeliveryMode };

/**
 * The check that runs before the first merge attempt and before every re-send: the
 * Issue is still in review at the same pull request and head (`pause`, a closed Issue
 * or a changed stage stops with no next action: a pull request merged meanwhile is in
 * CD, one GitHub finds not mergeable is a `conflict` the route sends to Deliver;
 * under `verify-after-merge` a merged one is `done`, which no push wake finishes, so
 * this run goes on to close it), no Shape-wrong report is pending (otherwise back to
 * Shape), and the pull request, read now, is open at `head`. Then answered review
 * threads are resolved, and unresolved ones that are findings go back to Deliver. The
 * pull request returned is read after any resolve, so a `blocked` state those threads
 * caused is not acted on.
 */
async function recheckMerge(
  scope: ReviewScope,
  pull: PullRequestState,
  head: string,
  shapeVersion: string,
): Promise<Recheck> {
  const { client, context, deps } = scope;
  // The merge cannot be undone: its re-check always reads GitHub's current state.
  freshReads(client);
  const snapshot = await readOpenSnapshot(scope);
  const stage = deriveStage(snapshot);
  const { delivery } = snapshot;
  const samePull =
    stage.stage === "review" &&
    stage.pullRequest.number === pull.number &&
    stage.pullRequest.headSha === head;
  if (!samePull) {
    scope.progress.mark();
    deps.log(`Not merging: the Issue is now ${describeStage(stage)}`);
    const unfinished = delivery === "verify-after-merge" && stage.stage === "done";
    return { next: unfinished ? await continueMerged(scope) : noNextAction };
  }
  if (await readPendingReport(client, issueOf(context), deps.log)) {
    deps.log("Not merging: the Shape is reported wrong; asking Deliver to return it");
    return { next: handBackToShape };
  }
  const readOpenAtHead = async () => {
    const detail = await readPullRequest(client, context.repo, pull.number);
    if (detail.headSha === head && detail.state === "open") {
      return detail;
    }
    scope.progress.mark();
    deps.log(`Not merging: ${pull.url} is no longer open at ${head}`);
    return undefined;
  };
  let detail = await readOpenAtHead();
  if (detail === undefined) {
    return { next: noNextAction };
  }
  const threads = await readThreads(client, context.repo, pull.number);
  const resolved = await resolveAnswered(client, threads);
  const findings = findingsOf(threads);
  if (findings.length > 0) {
    deps.log(`Not merging: ${pull.url} has unresolved review threads`);
    const text = threadList(findings);
    const { number } = pull;
    return {
      next: await sendBackToDeliver(scope, number, head, shapeVersion, text, findings),
    };
  }
  if (resolved > 0) {
    freshReads(client);
    detail = await readOpenAtHead();
    if (detail === undefined) {
      return { next: noNextAction };
    }
  }
  return { detail, delivery };
}

/** What the steps before the first merge attempt work on. */
interface Gate {
  scope: ReviewScope;
  pull: PullRequestState;
  head: string;
  shapeVersion: string;
  rebase: (message: string) => Promise<NextAction>;
}

/**
 * The stop for a pull request GitHub reports conflicting (back to Deliver) or blocked
 * (a wait for writers' approvals, else `review-blocked`); `undefined` for any other.
 */
async function mergeStateStop(
  gate: Gate,
  state: string | undefined,
): Promise<NextAction | undefined> {
  const { scope, pull, head, shapeVersion } = gate;
  if (state === "dirty") {
    return gate.rebase("GitHub reports `mergeable_state: dirty`.");
  }
  if (state !== "blocked") {
    return undefined;
  }
  const missing = await missingApprovals(scope.client, scope.context.repo, pull);
  if (missing !== undefined) {
    await writeApprovalWait(scope, pull, head, shapeVersion, missing);
    return noNextAction;
  }
  return blockReview(scope, mergeTitle, await describeBlocked(scope, pull));
}

/**
 * One recheck of the head on the newest base and the stage re-check after it, since
 * the commands may take minutes: a stop, or the base commit that passed (`undefined`
 * when the base declares no `checks`) and the delivery mode.
 */
async function recheckOnce(
  gate: Gate,
  context: JobContext,
  delivery: DeliveryMode,
): Promise<{ next: NextAction } | { base?: string; delivery: DeliveryMode }> {
  const { scope, pull, head, shapeVersion } = gate;
  const combined = await recheckCombined(scope, context, pull, head);
  if (combined.outcome === "skip") {
    return { delivery };
  }
  const again = await recheckMerge(scope, pull, head, shapeVersion);
  if ("next" in again) {
    return again;
  }
  if (combined.outcome === "conflict") {
    const message = `a local rebase of ${head} failed:\n\n${fenced(combined.message)}`;
    return { next: await gate.rebase(message) };
  }
  if (combined.outcome === "fail") {
    const text = failureText(pull.baseRef, head, combined);
    const number = pull.number;
    return { next: await sendBackToDeliver(scope, number, head, shapeVersion, text) };
  }
  const stop = await mergeStateStop(gate, again.detail.mergeableState);
  return stop === undefined
    ? { base: combined.base, delivery: again.delivery }
    : { next: stop };
}

/**
 * Under after-merge verification, the declared `checks` must pass on the head rebased
 * onto the newest base before the first merge attempt (Proposal R3.59). A base that
 * moved meanwhile is rechecked once more; a later move is left to the verification
 * after the merge. A finish Job runs no repository command: it asks for the review
 * stage when `checks` are declared.
 */
async function recheckBeforeMerge(
  gate: Gate,
  delivery: DeliveryMode,
): Promise<{ next: NextAction } | { delivery: DeliveryMode }> {
  const { scope, pull } = gate;
  const { client, context, deps } = scope;
  if (!isAgentContext(context)) {
    if ((await declaredChecks(scope, pull.baseRef)) === undefined) {
      return { delivery };
    }
    deps.log(`The merge of ${pull.url} needs the checks; asking for the review stage`);
    return { next: { stage: "review", reason: null } };
  }
  const first = await recheckOnce(gate, context, delivery);
  if ("next" in first || first.base === undefined) {
    return first;
  }
  freshReads(client);
  const newest = await readBranchHead(client, context.repo, pull.baseRef);
  if (newest === first.base) {
    return first;
  }
  deps.log(`\`${pull.baseRef}\` moved to ${newest}; rechecking once more`);
  return recheckOnce(gate, context, first.delivery);
}

/**
 * Merges a pull request the reviewer found clean at `head`, under the repository's
 * own rules: re-checks the stage (`pause` included) and the head, reads GitHub's
 * mergeability, resolves answered review threads and sends unresolved findings back to
 * Deliver, sends only conflicting work back to Deliver (a head that is merely
 * behind the base is merged as it is; GitHub's merge applies it), waits (marked
 * `approval-wait` comment, next action none) when a ruleset still lacks writers'
 * approvals or a writer's requested changes stand, stops on other unmet rules, and
 * merges only at `head` with an allowed method, chosen once. A pending report that
 * the Shape is wrong stops it and asks Deliver to hand the Issue back to Shape.
 * Under `verify-after-merge`, declared `checks` must first pass on the rebased head
 * (`recheckBeforeMerge`); the retries below never run them again.
 *
 * A failed attempt (405, 409, any other rejection, an unknown outcome) is re-sent up
 * to `maxRetries` times (Proposal R4.37–R4.38): each retry waits, then repeats the
 * full re-check above; a pull request GitHub now reports conflicting (`mergeable:
 * false` makes the stage `conflict`, or `dirty`) goes to Deliver at once (R3.54)
 * with no more attempts; anything else (behind, blocked, computing) is re-sent. The
 * outcome of the last attempt is then routed once (`notMergeable`; a rejection
 * naming the workflows permission is `review-blocked`, any other error is thrown).
 * Merging is not completion: CD events follow, so the next action is none. A merge
 * whose commit is the base head read right before the attempt left the base where it
 * was, so no push and no CD event follow; the run then goes on at once with the Issue
 * as GitHub shows it (`continueMerged`: CD green closes it, failed asks for the
 * CD-failure fix, pending waits for the CD completion; #771). Under
 * `verify-after-merge` the merge is the delivery and no push wake follows up, so every
 * successful merge goes on to `continueMerged`, which closes the Issue.
 * `shapeVersion` is the version of the Shape the review read; rebase requests
 * record it.
 */
export async function mergeReviewed(
  scope: ReviewScope,
  pull: PullRequestState,
  head: string,
  shapeVersion: string,
): Promise<NextAction> {
  const { client, deps } = scope;
  const first = await recheckMerge(scope, pull, head, shapeVersion);
  if ("next" in first) {
    return first.next;
  }
  const rebase = (message: string) =>
    sendBackToDeliver(
      scope,
      pull.number,
      head,
      shapeVersion,
      rebaseText(pull.baseRef, message),
    );
  const state = first.detail.mergeableState;
  if (first.detail.mergeable === null || state === "unknown") {
    deps.log(`Not merging: GitHub is still computing the mergeability of ${pull.url}`);
    return noNextAction;
  }
  const gate: Gate = { scope, pull, head, shapeVersion, rebase };
  const stop = await mergeStateStop(gate, state);
  if (stop !== undefined) {
    return stop;
  }
  let { delivery } = first;
  if (delivery === "verify-after-merge") {
    const checked = await recheckBeforeMerge(gate, delivery);
    if ("next" in checked) {
      return checked.next;
    }
    ({ delivery } = checked);
  }
  const method = await chooseMethod(scope, pull.baseRef);
  const what = `Merging ${pull.url}`;
  let last = await attemptMerge(scope, pull, head, method);
  for (let k = 1; last.outcome !== "merged"; k += 1) {
    if (k > maxRetries) {
      logGiveUp(client, what, attemptCause(last));
      break;
    }
    const error = last.outcome === "error" ? last.error : undefined;
    await waitToRetry(client, `${what} again`, error, k, attemptCause(last));
    const again = await recheckMerge(scope, pull, head, shapeVersion);
    if ("next" in again) {
      return again.next;
    }
    ({ delivery } = again);
    if (again.detail.mergeableState === "dirty") {
      return rebase("GitHub reports `mergeable_state: dirty`.");
    }
    last = await attemptMerge(scope, pull, head, method);
  }
  return routeLastAttempt({ scope, pull, head, delivery, rebase }, last);
}

/** The merge whose last attempt is routed. */
interface Merging {
  scope: ReviewScope;
  pull: PullRequestState;
  head: string;
  /** The delivery mode as the last re-check read it. */
  delivery: DeliveryMode;
  rebase: (message: string) => Promise<NextAction>;
}

/** Routes the outcome of the last merge attempt, once. */
async function routeLastAttempt(merging: Merging, last: Attempt): Promise<NextAction> {
  const { scope, pull, head, rebase } = merging;
  switch (last.outcome) {
    case "merged":
      if (merging.delivery === "verify-after-merge") {
        return continueMerged(scope);
      }
      if (last.mergeCommitSha === null || last.mergeCommitSha !== last.baseBefore) {
        return noNextAction;
      }
      scope.deps.log(
        `\`${pull.baseRef}\` did not move (still ${last.baseBefore}): no push follows, ` +
          "so this run goes on to the CD of that commit",
      );
      return continueMerged(scope);
    case "head-changed":
      scope.progress.mark();
      scope.deps.log(`Not merged: the head of ${pull.url} is no longer ${head}`);
      return noNextAction;
    case "not-mergeable":
      return notMergeable(scope, pull, head, last.message, rebase);
    case "error": {
      const { error } = last;
      const message =
        error instanceof GitHubError && error.code === "GITHUB_WRITE_REJECTED"
          ? responseMessage(error.cause)
          : undefined;
      if (message !== undefined && isWorkflowsRejection(message)) {
        return blockReview(scope, mergeTitle, workflowsReason(message));
      }
      throw error;
    }
  }
}

/**
 * A 405 from the last merge attempt. GitHub's message does not reliably say why, so
 * the pull request is read again: a head that moved or a pull request no longer open
 * stops with no next action, GitHub's own conflict signal (`mergeable: false` or
 * `dirty`) sends it back to Deliver, `behind` means an up-to-date requirement
 * stopped a merge that has no conflict, and a pull request GitHub is still computing
 * says so. Otherwise it is `review-blocked` naming GitHub's message.
 */
async function notMergeable(
  scope: ReviewScope,
  pull: PullRequestState,
  head: string,
  message: string,
  rebase: (message: string) => Promise<NextAction>,
): Promise<NextAction> {
  if (isWorkflowsRejection(message)) {
    return blockReview(scope, mergeTitle, workflowsReason(message));
  }
  if (/head branch was modified/i.test(message)) {
    scope.progress.mark();
    scope.deps.log(`Not merged: the head of ${pull.url} moved (${message})`);
    return noNextAction;
  }
  const after = await readPullRequest(scope.client, scope.context.repo, pull.number);
  if (after.headSha !== head || after.state !== "open") {
    scope.progress.mark();
    scope.deps.log(`Not merged: ${pull.url} is no longer open at ${head}`);
    return noNextAction;
  }
  if (after.mergeable === false || after.mergeableState === "dirty") {
    return rebase(message);
  }
  if (after.mergeableState === "behind") {
    return blockReview(scope, mergeTitle, outOfDateReason(pull, head, message));
  }
  if (after.mergeable === null || after.mergeableState === "unknown") {
    return blockReview(scope, mergeTitle, computingReason(pull, head, message));
  }
  return blockReview(
    scope,
    mergeTitle,
    `GitHub did not merge ${pull.url} at ${head}: ${message}`,
  );
}
