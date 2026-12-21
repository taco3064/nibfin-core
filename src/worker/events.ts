// A verified webhook delivery turned into a wake (R4.55): only the events in
// `subscribedEvents`, only for registered repositories, by the payload rules of
// `wakeTargetOf`, and only when the Issue's first Assignee registered the repository
// (R4.20, R4.22). A code scanning alert wakes nothing: it is read for the `request`
// of new CodeQL alerts (`codeql-alert.ts`).
import { issueOfBranch } from "../github/branches.ts";
import { usableTitle } from "../route/issue-title.ts";
import {
  type EventTarget,
  wakeTargetOf,
  type WakePayload,
} from "../route/wake-target.ts";
import { StageError } from "../stages/errors.ts";
import { type Alert, alertActions, alertOf } from "./codeql-alert.ts";
import { WorkerError } from "./http.ts";
import type { Subject, Wake } from "./queue.ts";

/**
 * The events and actions handled; `"any"` takes every action.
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
  code_scanning_alert: alertActions,
};

/** What the Worker reads of a delivery besides `WakePayload`. */
interface DeliveryPayload extends WakePayload {
  repository?: WakePayload["repository"] & { full_name?: string };
  issue?: WakePayload["issue"] & { assignees?: unknown; title?: unknown };
}

/** What the wake needs to know of this Worker. */
export interface DeliveryContext {
  isRegistered: (repo: string) => Promise<boolean>;
  /** Whether the user, as an Issue's first Assignee, registered the repository. */
  isAccepted: (userId: number, repo: string) => Promise<boolean>;
}

export type DeliveryDecision =
  | { state: "ignored"; code: string; repo?: string }
  | { state: "wake"; wake: Wake }
  | { state: "alert"; repo: string; alert: Alert }
  | { state: "withdraw"; repo: string; number: number };

const ignored = (code: string, repo?: string): DeliveryDecision => ({
  state: "ignored",
  code,
  ...(repo === undefined ? {} : { repo }),
});

function isRepoName(value: unknown): value is string {
  return typeof value === "string" && /^[^/\s]+\/[^/\s]+$/.test(value);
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

/** The Issue's title, when the payload is about that very Issue and has one. */
function issueTitle(payload: DeliveryPayload, subject: Subject): string | undefined {
  const issue = payload.issue as { number?: unknown; title?: unknown } | undefined;
  const own = "issue" in subject && issue?.number === subject.issue;
  return own ? usableTitle(issue?.title) : undefined;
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

/**
 * The Issue, commit or verification line of a target; a branch that is not an Issue's
 * has none.
 */
function subjectOf(target: EventTarget): Subject | undefined {
  if ("branch" in target) {
    const issue = issueOfBranch(target.branch);
    return issue === undefined ? undefined : { issue };
  }
  return target;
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

/** What a code scanning alert of a registered repository asks for. */
function alertDecision(value: unknown, repo: string): DeliveryDecision {
  const read = alertOf(value);
  if (read.kind === "raise") {
    return { state: "alert", repo, alert: read.alert };
  }
  return read.kind === "withdraw"
    ? { state: "withdraw", repo, number: read.number }
    : ignored("ALERT_IGNORED", repo);
}

/**
 * What a verified delivery wakes: an Issue route job (from `{ issue }`, or from the
 * Issue of a `nibfin/issue-*` branch), a commit route job (`{ sha }`), the
 * repository's verify job (a dispatched run on the default branch), or nothing,
 * with the code saying why. An `issues` payload with a first Assignee who did not
 * register the repository wakes nothing (R4.22); an empty Assignee list still wakes,
 * so the route reports the missing Assignee (R3.32). A payload without a field its
 * event always has is `400 STAGE_INPUT_INVALID`. A code scanning alert is answered
 * with the alert to file or to withdraw instead of a wake.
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
  if (eventName === "code_scanning_alert") {
    return alertDecision(value, repo);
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
  if (typeof assignee === "number" && !(await context.isAccepted(assignee, repo))) {
    return ignored("ASSIGNEE_NOT_SERVED", repo);
  }
  const wake: Wake = {
    repo,
    subject,
    stage: "verify" in subject ? "verify" : "route",
    writers: writer === undefined ? [] : [writer],
    unconditional: writer === undefined,
  };
  if (assignee !== undefined) {
    wake.assignee = assignee;
  }
  const title = issueTitle(payload, subject);
  if (title !== undefined) {
    wake.title = title;
  }
  return { state: "wake", wake };
}
