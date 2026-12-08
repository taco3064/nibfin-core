import {
  type ActingClient,
  type Actor,
  deriveStage,
  type IssueRef,
  type IssueSnapshot,
  nibfinLabels,
  readIssueSnapshot,
  type Repo,
  type Stage,
} from "../github/index.ts";
import {
  closedAsDelivered,
  currentReview,
  type FixReason,
  isDeliveryStage,
  type NextAction,
  pendingChoice,
  readChoice,
  readApprovalWait,
  readPendingReport,
  readRepairNeed,
  type RepairNeed,
  shapeNextAction,
} from "../stages/index.ts";

export { routeEvent, type RouteTarget } from "./event-issues.ts";

/**
 * The stage to run for an Issue; `dispatchStage` sends it to the Worker for the
 * Issue's first Assignee.
 */
export interface IssueRoute {
  stage: "scope" | "shape" | "deliver" | "review" | "finish";
  reason: FixReason | null;
  /**
   * All the Issue's Assignees in GitHub's order, never empty: `dispatchStage` takes
   * the first.
   */
  assignees: readonly Actor[];
}

/**
 * An Issue's route, whether it is open, its derived stage for the log, its Assignees
 * in GitHub's order (the repair agent's candidates, #778), and for an Issue that
 * derives `ineligible (pending)` its repair need (#777; `null` otherwise or when
 * there is nothing to repair).
 */
export interface RouteState {
  open: boolean;
  route: IssueRoute | null;
  stage: Stage;
  assignees: readonly Actor[];
  repair: RepairNeed | null;
}

const nothing: NextAction = { stage: null, reason: null };

/** Whether the Issue has `scope` or `request`, which put it in Nibfin's flow. */
function inDelivery(snapshot: IssueSnapshot): boolean {
  const { labels } = snapshot.issue;
  return labels.includes(nibfinLabels.scope) || labels.includes(nibfinLabels.request);
}

/**
 * The next action GitHub state asks for, composed from the stages' own rules:
 * `scope` → Scope (#734); `shape` → Shape; a delivery stage with a choice on a
 * repair record not yet applied → Shape (it applies the choice first, #779); a
 * delivery stage with a pending `shape-wrong` report → Deliver (its start removes
 * `shaped`); `review` with a current review comment → the Deliver `review` fix;
 * `review` whose current `approval-wait` comment still waits for approvals → none (a
 * submitted review wakes it); `review` whose current `approval-wait` comment has its
 * approvals or a writer's request for changes on the head → finish (the Shape review
 * already passed, so no agent runs); any other delivery stage → `shapeNextAction`
 * (`done` → finish); closed with `delivered`, by Nibfin or by hand, and with `scope`
 * or `request` → finish (wake only); anything else → none. A closed, delivered Issue
 * with neither label is a person's own step: no stage runs on it, since a finish job
 * could ask its Assignee for consent on it, and the route job of a closed Issue with
 * no route wakes the Issues it blocks.
 */
async function nextFor(
  client: ActingClient,
  issue: IssueRef,
  snapshot: IssueSnapshot,
  stage: Stage,
  log: (line: string) => void,
): Promise<NextAction> {
  if (stage.stage === "scope") {
    return { stage: "scope", reason: null };
  }
  if (stage.stage === "shape") {
    return { stage: "shape", reason: null };
  }
  if (isDeliveryStage(stage)) {
    if (pendingChoice(await readChoice(client, issue))) {
      return { stage: "shape", reason: null };
    }
    if (await readPendingReport(client, issue, log)) {
      return { stage: "deliver", reason: null };
    }
    if (stage.stage === "review") {
      const review = await currentReview(client, issue, stage.pullRequest);
      if (review?.current === true) {
        return { stage: "deliver", reason: "review" };
      }
      const wait = await readApprovalWait(client, issue, stage.pullRequest);
      if (wait?.kind === "waiting") {
        return nothing;
      }
      if (wait !== undefined) {
        return { stage: "finish", reason: null };
      }
    }
    return shapeNextAction(stage, issue.number, snapshot.delivery);
  }
  const closed = stage.stage === "ineligible" && stage.reason === "closed";
  if (closed && closedAsDelivered(snapshot) && inDelivery(snapshot)) {
    return { stage: "finish", reason: null };
  }
  return nothing;
}

/**
 * Reads the Issue and derives what runs next for it: the one authority for that
 * (#674). `route` is the stage, its reason and the Issue's Assignees in GitHub's order
 * (`dispatchStage` dispatches to the first, #739), or `null` when nothing should run
 * (paused, `pending`, no scope, blocked, no Assignee, waiting for CI or CD, …). A
 * route has at least one Assignee; only the first is dispatched to. An Issue that
 * derives `ineligible (pending)` also gets its repair need (`readRepairNeed`).
 */
export async function readRoute(
  client: ActingClient,
  repo: Repo,
  issue: number,
  log: (line: string) => void,
): Promise<RouteState> {
  const snapshot = await readIssueSnapshot(client, repo, issue);
  const stage = deriveStage(snapshot);
  const ref = { ...repo, number: issue };
  const next = await nextFor(client, ref, snapshot, stage, log);
  const { assignees } = snapshot.issue;
  const open = snapshot.issue.state === "open";
  const pending = stage.stage === "ineligible" && stage.reason === "pending";
  const repair = pending ? await readRepairNeed(client, ref) : null;
  if (next.stage === null || assignees.length === 0) {
    return { open, route: null, stage, assignees, repair };
  }
  const route = { stage: next.stage, reason: next.reason, assignees };
  return { open, route, stage, assignees, repair };
}
