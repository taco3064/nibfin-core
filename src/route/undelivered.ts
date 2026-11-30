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
import { chooseAssignee, type DispatchScope, dispatchRoute } from "./dispatch.ts";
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
 * silently. An Issue without an Assignee, or none of whose Assignees has a Nibfin
 * runner, is an ordinary assignment (Proposal R4.22): it is only logged. An Issue that
 * already has `pending` never derives `blocked`, so a stop is written once. Returns
 * whether the Issue was such a case; a failed write is thrown.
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
  if (!(await usesNibfin(scope, state.assignees))) {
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
 * Whether an Assignee of the Issue uses Nibfin: under the Actions route, one of them
 * has a Nibfin runner of the execution repository; under the Worker route, the Issue
 * has a first Assignee (Proposal R4.20), whose route job this Worker runs.
 */
async function usesNibfin(
  scope: DispatchScope,
  assignees: readonly Actor[],
): Promise<boolean> {
  if (scope.kind === "worker") {
    return assignees.length > 0;
  }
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
