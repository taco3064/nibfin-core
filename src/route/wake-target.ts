// The payload rules of a wake: which Issue, branch or commit one GitHub event of a
// repository names, decided from the payload alone. The Nibfin Worker uses them, so
// the module imports no Node or GitHub client code.
import type { Repo } from "../github/repo.ts";
import { StageError } from "../stages/errors.ts";
import type { RouteTarget } from "./event-issues.ts";

interface Named {
  name?: unknown;
}

interface FullName {
  full_name?: unknown;
}

/**
 * The fields of a GitHub event payload the wake reads; all others are ignored. A
 * payload comes from outside, so every field is `unknown` and read through a type
 * check: a field of the wrong type counts as missing.
 */
export interface WakePayload {
  action?: unknown;
  sender?: { login?: unknown };
  repository?: { default_branch?: unknown };
  issue?: { number?: unknown; state?: unknown; labels?: unknown };
  label?: Named;
  pull_request?: { head?: { ref?: unknown; repo?: FullName | null } };
  workflow_run?: {
    event?: unknown;
    head_branch?: unknown;
    head_sha?: unknown;
    head_repository?: FullName | null;
  };
  check_suite?: { app?: { slug?: unknown } | null; head_branch?: unknown };
  sha?: unknown;
  ref?: unknown;
  after?: unknown;
}

/**
 * What a wake names: a target the route maps to Issues, or the repository's
 * verification line, which belongs to no Issue.
 */
export type EventTarget = RouteTarget | { verify: true };

/**
 * What an event names: nothing (`skip`, with the log line saying why), or `target`,
 * to be woken after `writer` (when set) is found to have admin or write permission.
 */
export type WakeTarget =
  | { kind: "skip"; reason: string }
  | { kind: "wake"; target: EventTarget; writer: string | undefined };

const issueBranchPrefix = "nibfin/issue-";
/**
 * Labels Nibfin's own stages add and remove; their changes wake nothing, except
 * `delivered` added to an Issue that is not open (`deliveredByHand`).
 */
const ownLabels: ReadonlySet<string> = new Set(["shaped", "delivered"]);

function invalidEvent(eventName: string, field: string): StageError {
  return new StageError("STAGE_INPUT_INVALID", `The ${eventName} event has no ${field}`);
}

/** The value when it is text; any other type counts as missing. */
const text = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;

/**
 * The names of a payload's labels. A value that is not a list has none, and an entry
 * that is not an object with a text name is left out.
 */
function labelNames(labels: unknown): string[] {
  if (!Array.isArray(labels)) {
    return [];
  }
  return labels.flatMap((entry: unknown) => {
    const name = typeof entry === "object" && entry !== null
      ? text((entry as Named).name)
      : undefined;
    return name === undefined ? [] : [name];
  });
}

const skip = (reason: string): WakeTarget => ({ kind: "skip", reason });

/**
 * Whether the event completes a person's delivery of an Issue: it adds `delivered`
 * to an Issue that is not open (closed first, marked afterwards), or it closes an
 * Issue that already has `delivered` (marked first). Such an event wakes the Issue
 * whatever its other labels, so a step a person does outside automatic delivery,
 * with neither `scope` nor `request`, still releases the Issues it blocks. Nibfin's
 * own close adds the label while the Issue is still open. A payload without the
 * state also wakes; the route decides from GitHub, and an extra wake does no
 * repeated work (R4.35).
 */
function deliveredByHand(payload: WakePayload): boolean {
  if (payload.action === "closed") {
    return labelNames(payload.issue?.labels).includes("delivered");
  }
  return (
    payload.action === "labeled" &&
    text(payload.label?.name) === "delivered" &&
    payload.issue?.state !== "open"
  );
}

function issuesTarget(payload: WakePayload, name: string): WakeTarget {
  const number = payload.issue?.number;
  if (typeof number !== "number") {
    throw invalidEvent("issues", "issue");
  }
  const labels = labelNames(payload.issue?.labels);
  const byHand = deliveredByHand(payload);
  if (!byHand && !labels.includes("scope") && !labels.includes("request")) {
    return skip(`${name}#${number} has no scope or request label; not routed`);
  }
  const { action } = payload;
  const label = text(payload.label?.name);
  if (
    (action === "labeled" || action === "unlabeled") &&
    label !== undefined &&
    ownLabels.has(label) &&
    !byHand
  ) {
    return skip(`Nibfin's own label change (${action} ${label}); not routed`);
  }
  const writer = text(payload.sender?.login);
  if (writer === undefined) {
    throw invalidEvent("issues", "sender");
  }
  return { kind: "wake", target: { issue: number }, writer };
}

/**
 * The branch a review wakes: a `nibfin/issue-*` head of the same repository; any
 * other review is a skip with its reason. The sender is checked apart
 * (`reviewWriter`).
 */
export function reviewBranch(
  payload: WakePayload,
  name: string,
): { branch: string } | { skip: string } {
  const head = payload.pull_request?.head;
  const branch = text(head?.ref);
  if (branch === undefined || !branch.startsWith(issueBranchPrefix)) {
    return { skip: "A review on a pull request that is not Nibfin's; not routed" };
  }
  const headRepo = text(head?.repo?.full_name);
  if (headRepo !== name) {
    const from = headRepo ?? "an unknown repository";
    return { skip: `A review on a pull request from ${from}; not routed` };
  }
  return { branch };
}

/** The review's sender, which must write before its branch is woken. */
export function reviewWriter(payload: WakePayload): string {
  const writer = text(payload.sender?.login);
  if (writer === undefined) {
    throw invalidEvent("pull_request_review", "sender");
  }
  return writer;
}

function reviewTarget(payload: WakePayload, name: string): WakeTarget {
  const found = reviewBranch(payload, name);
  if ("skip" in found) {
    return skip(found.skip);
  }
  return { kind: "wake", target: found, writer: reviewWriter(payload) };
}

function workflowRunTarget(payload: WakePayload, name: string): EventTarget | string {
  const run = payload.workflow_run;
  const branch = text(payload.repository?.default_branch);
  // A verification stage is such a run; the verify job reads the mode itself.
  if (text(run?.event) === "workflow_dispatch" && branch !== undefined &&
    run?.head_branch === branch) {
    return { verify: true };
  }
  if (run?.event === "pull_request") {
    const branch = run.head_branch;
    if (typeof branch !== "string" || !branch.startsWith(issueBranchPrefix)) {
      return "A run of a pull request that is not Nibfin's; not routed";
    }
    const headRepo = text(run.head_repository?.full_name);
    if (headRepo !== name) {
      return `A pull request from ${headRepo ?? "an unknown repository"}; not routed`;
    }
    return { branch };
  }
  const sha = text(run?.head_sha);
  if (sha === undefined) {
    throw invalidEvent("workflow_run", "head_sha");
  }
  return { sha };
}

function checkSuiteTarget(payload: WakePayload): RouteTarget | string {
  const suite = payload.check_suite;
  const branch = suite?.head_branch;
  if (suite?.app?.slug === "github-actions" || typeof branch !== "string" || !branch) {
    return "A check suite of GitHub Actions or of no branch; not routed";
  }
  return { branch };
}

function pushTarget(payload: WakePayload): RouteTarget | string {
  const branch = text(payload.repository?.default_branch);
  if (branch === undefined || payload.ref !== `refs/heads/${branch}`) {
    return "A push to a branch that is not the default branch; not routed";
  }
  const after = text(payload.after);
  if (after === undefined) {
    throw invalidEvent("push", "after");
  }
  return { sha: after };
}

function statusSha(payload: WakePayload): string {
  const sha = text(payload.sha);
  if (sha === undefined) {
    throw invalidEvent("status", "sha");
  }
  return sha;
}

/** The target of an event that wakes without a permission check, or why it skips. */
function unconditionalTarget(
  eventName: string,
  payload: WakePayload,
  name: string,
): EventTarget | string {
  switch (eventName) {
    case "workflow_run":
      return workflowRunTarget(payload, name);
    case "check_suite":
      return checkSuiteTarget(payload);
    case "status":
      return { sha: statusSha(payload) };
    case "push":
      return pushTarget(payload);
    default:
      return `The ${eventName} event is not routed`;
  }
}

/**
 * What an event of `repo` names, decided from its payload alone:
 *
 * - `issues`: a delivery by hand (`labeled delivered` on an Issue whose state is not
 *   `open`, or `closed` on an Issue that has `delivered`) wakes whatever the other
 *   labels; any other event needs `scope` or `request`, and a `labeled` or
 *   `unlabeled` `shaped` or `delivered` wakes nothing; then `{ issue }`, if the
 *   sender writes;
 * - `pull_request_review`: a `nibfin/issue-*` head of the same repository,
 *   `{ branch }`, if the sender writes;
 * - `workflow_run`: of a `workflow_dispatch` on the default branch, `{ verify }`;
 *   of a `pull_request`, a `nibfin/issue-*` head of the same repository,
 *   `{ branch }` (a failed check is never routed by commit); any other,
 *   `{ sha: head_sha }`;
 * - `check_suite`: not of the `github-actions` app and with a head branch,
 *   `{ branch }`;
 * - `status`: `{ sha }`; `push`: only to the default branch, `{ sha: after }`;
 * - any other event is not routed.
 *
 * A payload without a field its event always has, or with it of the wrong type, is
 * `STAGE_INPUT_INVALID`; any other field of the wrong type is ignored.
 */
export function wakeTargetOf(
  eventName: string,
  payload: WakePayload,
  repo: Repo,
): WakeTarget {
  const name = `${repo.owner}/${repo.repo}`;
  if (eventName === "pull_request_review") {
    return reviewTarget(payload, name);
  }
  if (eventName === "issues") {
    return issuesTarget(payload, name);
  }
  const target = unconditionalTarget(eventName, payload, name);
  return typeof target === "string"
    ? skip(target)
    : { kind: "wake", target, writer: undefined };
}
