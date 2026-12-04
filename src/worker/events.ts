// A verified webhook delivery turned into a wake (R4.55): only the events Nibfin's
// Issue workflow subscribes to, only for registered repositories, with the same
// payload rules as the Action's wake (`wakeTargetOf`), and only when the Issue's
// first Assignee is one this Worker serves (R4.20, R4.22).
import { issueOfBranch } from "../github/branches.ts";
import type { RouteTarget } from "../route/event-issues.ts";
import { wakeTargetOf, type WakePayload } from "../route/wake-target.ts";
import { StageError } from "../stages/errors.ts";
import { WorkerError } from "./http.ts";
import type { Subject, Wake } from "./queue.ts";

/**
 * The events and actions handled, matching `templates/workflows/nibfin-issue.yml.eta`
 * (a test keeps them equal); `"any"` takes every action.
 */
export const subscribedEvents: Readonly<Record<string, readonly string[] | "any">> = {
  issues: [
    "opened",
    "reopened",
    "closed",
    "assigned",
    "unassigned",
    "labeled",
    "unlabeled",
  ],
  pull_request_review: ["submitted"],
  workflow_run: ["completed"],
  check_suite: ["completed"],
  status: "any",
  push: "any",
};

/** What the Worker reads of a delivery besides `WakePayload`. */
interface DeliveryPayload extends WakePayload {
  repository?: WakePayload["repository"] & { full_name?: string };
  issue?: WakePayload["issue"] & { assignees?: unknown };
}

/** What the wake needs to know of this Worker. */
export interface DeliveryContext {
  isRegistered: (repo: string) => Promise<boolean>;
  /** Whether this Worker serves the user as an Issue's first Assignee. */
  isAccepted: (userId: number) => Promise<boolean>;
}

export type DeliveryDecision =
  | { state: "ignored"; code: string; repo?: string }
  | { state: "wake"; wake: Wake };

const ignored = (code: string, repo?: string): DeliveryDecision => ({
  state: "ignored",
  code,
  ...(repo === undefined ? {} : { repo }),
});

function isRepoName(value: unknown): value is string {
  return typeof value === "string" && /^[^/\s]+\/[^/\s]+$/.test(value);
}

function isIssueNumber(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0;
}

function isSubscribed(eventName: string, action: unknown): boolean {
  const actions = Object.hasOwn(subscribedEvents, eventName)
    ? subscribedEvents[eventName]
    : [];
  return actions === "any" || (typeof action === "string" && actions.includes(action));
}

/**
 * The first Assignee of an `issues` payload: its user id, `null` for an empty list,
 * or `undefined` when the payload does not say.
 */
function firstAssignee(
  eventName: string,
  payload: DeliveryPayload,
): number | null | undefined {
  const assignees = payload.issue?.assignees;
  if (eventName !== "issues" || !Array.isArray(assignees)) {
    return undefined;
  }
  if (assignees.length === 0) {
    return null;
  }
  const first: unknown = assignees[0];
  const id = typeof first === "object" && first !== null
    ? (first as { id?: unknown }).id
    : undefined;
  return typeof id === "number" ? id : undefined;
}

function wakeTarget(eventName: string, payload: DeliveryPayload, repo: string) {
  const [owner, name] = repo.split("/");
  try {
    return wakeTargetOf(eventName, payload, { owner, repo: name });
  } catch (error) {
    if (error instanceof StageError) {
      throw new WorkerError(400, error.code, error.message);
    }
    throw error;
  }
}

/** The Issue or commit of a target; a branch that is not an Issue's has none. */
function subjectOf(target: RouteTarget): Subject | undefined {
  if ("branch" in target) {
    const issue = issueOfBranch(target.branch);
    return issue === undefined ? undefined : { issue };
  }
  return target;
}

/** What a delivery says about the title of one Issue. */
export interface TitleChange {
  repo: string;
  issue: number;
  /** The title to keep; absent when a kept one must go. */
  title?: string;
}

/**
 * The Issue title an `issues` payload carries, whatever its action, since a rename wakes
 * nothing. The title goes when the Issue is not open, was deleted or transferred, or has
 * no usable title. Another event, or a payload that does not name a repository and an
 * Issue number, says nothing; no payload throws, so a title never fails a delivery.
 */
export function titleChange(eventName: string, value: unknown): TitleChange | undefined {
  if (eventName !== "issues" || typeof value !== "object" || value === null) {
    return undefined;
  }
  const payload = value as {
    action?: unknown;
    repository?: { full_name?: unknown } | null;
    issue?: { number?: unknown; state?: unknown; title?: unknown } | null;
  };
  const repo = payload.repository?.full_name;
  const { number, state, title } = payload.issue ?? {};
  if (!isRepoName(repo) || !isIssueNumber(number)) {
    return undefined;
  }
  const gone =
    state !== "open" || payload.action === "deleted" || payload.action === "transferred";
  return gone || typeof title !== "string" || title === ""
    ? { repo, issue: number }
    : { repo, issue: number, title };
}

/**
 * The repository a `push` payload changed the default branch of. A payload that does
 * not name the default branch counts as a push to it. No payload throws.
 */
export function defaultBranchPush(eventName: string, value: unknown): string | undefined {
  if (eventName !== "push" || typeof value !== "object" || value === null) {
    return undefined;
  }
  const { ref, repository } = value as {
    ref?: unknown;
    repository?: { full_name?: unknown; default_branch?: unknown } | null;
  };
  const repo = repository?.full_name;
  const branch = repository?.default_branch;
  const other = typeof branch === "string" && ref !== `refs/heads/${branch}`;
  return isRepoName(repo) && !other ? repo : undefined;
}

/**
 * What a verified delivery wakes: an Issue route job (from `{ issue }`, or from the
 * Issue of a `nibfin/issue-*` branch), a commit route job (`{ sha }`), or nothing,
 * with the code saying why. An `issues` payload with a first Assignee this Worker
 * does not serve wakes nothing (R4.22); an empty Assignee list still wakes, so the
 * route reports the missing Assignee (R3.32). A payload without a field its event
 * always has is `400 STAGE_INPUT_INVALID`.
 */
export async function decideDelivery(
  eventName: string,
  value: unknown,
  context: DeliveryContext,
): Promise<DeliveryDecision> {
  if (typeof value !== "object" || value === null) {
    throw new WorkerError(400, "WEBHOOK_PAYLOAD_INVALID", "The payload is not an object");
  }
  const payload = value as DeliveryPayload;
  if (!isSubscribed(eventName, payload.action)) {
    return ignored("EVENT_IGNORED");
  }
  const repo = payload.repository?.full_name;
  if (!isRepoName(repo)) {
    return ignored("REPO_UNKNOWN");
  }
  if (!(await context.isRegistered(repo))) {
    return ignored("REPO_NOT_REGISTERED", repo);
  }
  const decided = wakeTarget(eventName, payload, repo);
  if (decided.kind === "skip") {
    return ignored("WAKE_SKIPPED", repo);
  }
  const { target, writer } = decided;
  const subject = subjectOf(target);
  if (subject === undefined) {
    return ignored("WAKE_NO_ISSUE", repo);
  }
  const assignee = firstAssignee(eventName, payload);
  if (typeof assignee === "number" && !(await context.isAccepted(assignee))) {
    return ignored("ASSIGNEE_NOT_SERVED", repo);
  }
  const wake: Wake = {
    repo,
    subject,
    stage: "route",
    writers: writer === undefined ? [] : [writer],
    unconditional: writer === undefined,
  };
  if (assignee !== undefined) {
    wake.assignee = assignee;
  }
  return { state: "wake", wake };
}
