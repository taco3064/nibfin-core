import {
  type Actor,
  type DependencyIssue,
  type IssueRef,
  readBlocking,
  readRunners,
  type Repo,
  undeliveredBlockers,
} from "../github/index.ts";
import { requestPerson, StageError } from "../stages/index.ts";
import {
  type ActionsScope,
  chooseAssignee,
  type DispatchScope,
  dispatchRoute,
  routeForAssignee,
  type WorkerScope,
} from "./dispatch.ts";
import type { RouteState } from "./route.ts";

const nameOf = (issue: IssueRef) => `${issue.owner}/${issue.repo}#${issue.number}`;

/**
 * The stop for an Issue whose Blocked by holds `blockers`, Issues closed without
 * `delivered`: they will never clear it, so a person removes or replaces them.
 */
export function undeliveredError(blockers: readonly DependencyIssue[]): StageError {
  const urls = blockers.map((blocker) => blocker.url).join(", ");
  const these = blockers.length === 1 ? "This blocker is" : "These blockers are";
  return new StageError(
    "STAGE_BLOCKER_UNDELIVERED",
    `This Issue is Blocked by ${urls}. ${these} closed without \`delivered\`, so ` +
      "it will never clear this Issue (only Closed + `delivered` clears a blocker). " +
      "Remove that Blocked by, or replace it with the Issue that delivers the work, " +
      "then remove `pending`.",
  );
}

/**
 * For an Issue the route found `ineligible (blocked)` with at least one blocker closed
 * without `delivered`: asks a person through `pending` and its comment with the code
 * `STAGE_BLOCKER_UNDELIVERED` (Proposal R4.6, R3.32), so the Issue does not wait
 * silently. An Issue without an Assignee, or none of whose Assignees uses Nibfin, is an
 * ordinary assignment (Proposal R4.22): nothing is written. Under the Actions route an
 * Assignee uses Nibfin when they have a runner of the execution repository. Under the
 * Worker route only the Issue's own job that names its first Assignee writes; any other
 * job hands the stop to a route job for that Assignee, which the Worker ignores when it
 * does not serve them. An Issue that already has `pending` never derives `blocked`, so
 * a stop is written once. Returns whether the Issue was such a case; a failed write is
 * thrown.
 */
export async function stopUndelivered(
  scope: DispatchScope,
  issue: IssueRef,
  state: Pick<RouteState, "stage" | "assignees">,
  url: string | undefined,
): Promise<boolean> {
  const { stage } = state;
  if (stage.stage !== "ineligible" || stage.reason !== "blocked") {
    return false;
  }
  const dead = undeliveredBlockers(stage.blockers);
  if (dead.length === 0) {
    return false;
  }
  const name = nameOf(issue);
  const urls = dead.map((blocker) => blocker.url).join(", ");
  const first = state.assignees.at(0);
  if (scope.kind === "worker" && !namesFirstAssignee(scope, issue, first)) {
    if (first === undefined) {
      scope.log(`${name}: ${urls} closed without delivered; no Assignee, so nothing is ` +
        "written");
      return true;
    }
    // This job may run on any host of the Worker, so it does not show that the Worker
    // serves the first Assignee: a route job naming them decides, and the Worker
    // ignores it when it does not serve them (an ordinary assignment).
    scope.log(
      `${name}: ${urls} closed without delivered; the stop is left to a route job for ` +
        "the first Assignee",
    );
    await routeForAssignee(scope, issue, issue.number, first.id);
    return true;
  }
  if (scope.kind !== "worker" && !(await usesNibfin(scope, state.assignees))) {
    scope.log(
      `${name}: ${urls} closed without delivered; no Assignee has a Nibfin runner, ` +
        "so nothing is written",
    );
    return true;
  }
  await requestPerson(scope.client, issue, undeliveredError(dead), url);
  scope.log(`${name}: added pending, ${urls} closed without delivered`);
  return true;
}

/**
 * Whether this Worker-route job is the Issue's own job and names its first Assignee
 * (Proposal R4.20). The Worker starts a job that names an Assignee only on that user's
 * hosts, so such a job shows that the Worker serves them; a job without an Assignee
 * may run on any host.
 */
function namesFirstAssignee(
  scope: WorkerScope,
  issue: IssueRef,
  first: Actor | undefined,
): boolean {
  const { job } = scope;
  return first !== undefined &&
    job.repo.toLowerCase() === `${issue.owner}/${issue.repo}`.toLowerCase() &&
    job.issue === issue.number &&
    job.assignee === first.id;
}

/** Whether an Assignee has a Nibfin runner of the execution repository (Actions). */
async function usesNibfin(
  scope: ActionsScope,
  assignees: readonly Actor[],
): Promise<boolean> {
  const ids = assignees.map((assignee) => assignee.id);
  const runners = ids.length === 0 ? [] : await readRunners(scope.client, scope.runRepo);
  return chooseAssignee(ids, runners) !== undefined;
}

/**
 * After an Issue closed without a delivery: dispatches a route run for every open
 * Issue it blocks, in that Issue's repository (Proposal R4.30). Each route then decides
 * in its own concurrency group, which stops it with `pending` when this Issue can no
 * longer clear it (`stopUndelivered`).
 */
export async function wakeBlocked(scope: DispatchScope, issue: IssueRef): Promise<void> {
  const downstream = await readBlocking(scope.client, issue);
  for (const blocked of downstream.filter((candidate) => candidate.state === "open")) {
    const repo: Repo = { owner: blocked.owner, repo: blocked.repo };
    await dispatchRoute(scope, repo, { issue: blocked.number });
  }
}
