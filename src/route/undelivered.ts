import {
  type Actor,
  type DependencyIssue,
  type IssueRef,
  readBlocking,
  type Repo,
  undeliveredBlockers,
} from "../github/index.ts";
import { requestPerson, StageError } from "../stages/index.ts";
import {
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
 * ordinary assignment (Proposal R4.22): nothing is written. Only the Issue's own job
 * that names its first Assignee writes; any other job hands the stop to a route job
 * for that Assignee, which the Worker ignores when it does not serve them. An Issue
 * that already has `pending` never derives `blocked`, so a stop is written once.
 * Returns whether the Issue was such a case; a failed write is thrown.
 */
export async function stopUndelivered(
  scope: WorkerScope,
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
  if (!namesFirstAssignee(scope, issue, first)) {
    if (first === undefined) {
      scope.log(`${name}: ${urls} closed without delivered; no Assignee, so nothing is ` +
        "written");
      return true;
    }
    // This job does not name the first Assignee, so it does not show that the Worker
    // serves them: a route job naming them decides, and the Worker ignores it when it
    // does not serve them (an ordinary assignment).
    scope.log(
      `${name}: ${urls} closed without delivered; the stop is left to a route job for ` +
        "the first Assignee",
    );
    await routeForAssignee(scope, issue, issue.number, first.id);
    return true;
  }
  await requestPerson(scope.client, issue, undeliveredError(dead), url);
  scope.log(`${name}: added pending, ${urls} closed without delivered`);
  return true;
}

/**
 * Whether this job is the Issue's own job and names its first Assignee
 * (Proposal R4.20). The Worker queues a job that names an Assignee only when that
 * Assignee registered the repository, so such a job shows that the Worker serves them;
 * a job without an Assignee is queued whoever the first Assignee is.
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

/**
 * After an Issue closed with no stage to run: dispatches a route run for every open
 * Issue it blocks, in that Issue's repository (Proposal R4.29, R4.30). Each route then
 * decides in that Issue's own job: it starts when its blockers are all delivered, and
 * stops with `pending` when one closed without `delivered` can never clear it
 * (`stopUndelivered`).
 */
export async function wakeBlocked(scope: WorkerScope, issue: IssueRef): Promise<void> {
  const downstream = await readBlocking(scope.client, issue);
  for (const blocked of downstream.filter((candidate) => candidate.state === "open")) {
    const repo: Repo = { owner: blocked.owner, repo: blocked.repo };
    await dispatchRoute(scope, repo, { issue: blocked.number });
  }
}
