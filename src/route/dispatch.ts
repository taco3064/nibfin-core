import type { ActingClient, Actor, Repo } from "../github/index.ts";
import type { HostJob } from "../host/job.ts";
import type { FixReason, RepairDispatcher } from "../stages/index.ts";
import { type HostPost, postHost, refusalOf } from "../stages/host-socket.ts";
import type { VerifyStage } from "../verify/line.ts";
import { usableTitle } from "./issue-title.ts";
import type { IssueRoute } from "./route.ts";

/**
 * What a route or post-stage job dispatches with: every wake goes to the Worker through
 * the job socket (Proposal R4.32), which serializes each Issue and merges duplicate
 * wakes (R4.36). `job` is the running job; `post` replaces the socket call in tests.
 */
export interface WorkerScope {
  kind: "worker";
  client: ActingClient;
  socket: string;
  job: HostJob;
  log: (line: string) => void;
  post?: HostPost;
}

const repoName = (repo: Repo) => `${repo.owner}/${repo.repo}`;

/** A wake `POST /jobs` sends to the Worker; only `verify` names no Issue. */
interface JobWake {
  repo: Repo;
  issue?: number;
  stage: string;
  reason?: string;
  assignee?: number;
  /** The Issue's title, for `/live`; sent only when a job keeps it. */
  title?: string;
  /** The one stage a `verify` job runs on a host; absent for a pass. */
  verifyStage?: VerifyStage;
}

/**
 * Sends `wake` to the Worker through the job socket and returns whether it queued
 * (`202`, a new or merged job). `200 ignored` (the Worker does not serve the
 * Assignee, an ordinary assignment, Proposal R4.22) and `404 REPO_NOT_REGISTERED` (a
 * repository this Worker does not handle) are logged, not errors. Any other answer
 * fails with the host's or the Worker's code (R1.14).
 */
async function postWake(scope: WorkerScope, wake: JobWake): Promise<boolean> {
  const subject = wake.issue === undefined ? "" : `#${wake.issue}`;
  const name = `${repoName(wake.repo)}${subject} · ${wake.stage}`;
  const title = usableTitle(wake.title);
  const body = {
    repo: repoName(wake.repo),
    ...(wake.issue === undefined ? {} : { issue: wake.issue }),
    stage: wake.stage,
    ...(wake.reason === undefined ? {} : { reason: wake.reason }),
    ...(wake.assignee === undefined ? {} : { assignee: wake.assignee }),
    ...(title === undefined ? {} : { title }),
    ...(wake.verifyStage === undefined ? {} : { verifyStage: wake.verifyStage }),
  };
  const answer = await (scope.post ?? postHost)(scope.socket, "/jobs", body);
  const { state, id, code } = (answer.body ?? {}) as Record<string, unknown>;
  if (answer.status === 202) {
    scope.log(`Sent ${name} to the Worker: ${String(state)} as job ${String(id)}`);
    return true;
  }
  if (answer.status === 200 && state === "ignored") {
    scope.log(
      `${name}: the Worker does not serve this Assignee (${String(code)}); an ` +
        "ordinary assignment, nothing dispatched",
    );
    return false;
  }
  if (answer.status === 404 && code === "REPO_NOT_REGISTERED") {
    scope.log(`${name}: ${repoName(wake.repo)} is not handled by this Worker; skipped`);
    return false;
  }
  throw refusalOf("/jobs", answer);
}

/**
 * Hands the Issue's route to `assignee` through the Worker: a `route` job that names
 * the Assignee is queued only when that user registered the repository, and the Worker
 * answers `ignored` when it does not serve them (Proposal R4.22). Returns whether the
 * Worker queued it.
 */
export function routeForAssignee(
  scope: WorkerScope,
  repo: Repo,
  issue: number,
  assignee: number,
): Promise<boolean> {
  return postWake(scope, { repo, issue, stage: "route", assignee });
}

/**
 * Wakes the route of an Issue, with `reason` when given (the commit signal of
 * `runRoute`). Core sends every such wake; the Worker merges duplicates.
 */
export async function dispatchRoute(
  scope: WorkerScope,
  repo: Repo,
  target: { issue: number },
  reason?: string,
): Promise<void> {
  await postWake(scope, { repo, issue: target.issue, stage: "route", reason });
}

/**
 * Wakes the repository's verification job: a pass over its line, or with
 * `verifyStage` the job that runs one `run` stage in a host's verification slot
 * (R5.96). The Worker runs one such job per repository at a time and merges repeated
 * wakes into the queued one (Proposal R4.36, R5.94).
 */
export async function dispatchVerify(
  scope: WorkerScope,
  repo: Repo,
  verifyStage?: VerifyStage,
): Promise<void> {
  await postWake(scope, { repo, stage: "verify", verifyStage });
}

/** What `planDispatch` plans for: a route's stage, or the repair agent (#778). */
export interface DispatchTarget {
  stage: IssueRoute["stage"] | "repair";
  reason: FixReason | null;
  assignees: readonly Actor[];
}

/**
 * What `planDispatch` found: `none` (no Assignee) or `ready` (dispatch to
 * `assignee`).
 */
export type DispatchPlan = { kind: "none" } | { kind: "ready"; assignee: number };

/**
 * Plans the dispatch of `target`'s stage for the Issue (Proposal R4.20): only the
 * first Assignee counts, and without one nothing is dispatched (the route reports
 * `no-assignee`). Nothing is read: the Worker merges duplicates, and the job asks for
 * consent when it starts.
 */
export function planDispatch(
  scope: WorkerScope,
  repo: Repo,
  issue: number,
  target: DispatchTarget,
): DispatchPlan {
  const first = target.assignees.at(0);
  if (first === undefined) {
    scope.log(`${repoName(repo)}#${issue}: no Assignee; nothing dispatched`);
    return { kind: "none" };
  }
  return { kind: "ready", assignee: first.id };
}

/**
 * The reason a stage is sent with: the stage's own, and for `finish` of the Issue
 * whose job carries the commit signal `commit:<sha>`, that signal, so the finish job
 * knows the merge's push runs.
 */
function workerReason(
  scope: WorkerScope,
  repo: Repo,
  issue: number,
  target: DispatchTarget,
): string | undefined {
  if (target.reason !== null) {
    return target.reason;
  }
  const { job } = scope;
  const own = job.repo.toLowerCase() === repoName(repo).toLowerCase() &&
    job.issue === issue;
  const signal = /^commit:[0-9a-f]{40}$/.test(job.reason ?? "");
  return target.stage === "finish" && own && signal ? job.reason : undefined;
}

/** Sends the stage to the Worker; whether it was queued. */
function postStage(
  scope: WorkerScope,
  repo: Repo,
  issue: number,
  target: DispatchTarget,
  assignee: number,
  title: string,
): Promise<boolean> {
  const reason = workerReason(scope, repo, issue, target);
  const { stage } = target;
  return postWake(scope, { repo, issue, stage, reason, assignee, title });
}

/**
 * Dispatches the stage of `route` for the Issue to its first Assignee (`planDispatch`),
 * with the Issue's `title`. Returns whether the Worker queued the job (a new or merged
 * one).
 */
export async function dispatchStage(
  scope: WorkerScope,
  repo: Repo,
  issue: number,
  route: IssueRoute,
  title: string,
): Promise<boolean> {
  const plan = planDispatch(scope, repo, issue, route);
  if (plan.kind !== "ready") {
    return false;
  }
  return postStage(scope, repo, issue, route, plan.assignee, title);
}

/**
 * The repair stage's dispatcher for the Issue (#778): plans and dispatches the
 * `repair` stage to one of `assignees`. The Worker merges a repeated repair job into
 * the queued one (Proposal R4.36).
 */
export function repairDispatcher(
  scope: WorkerScope,
  repo: Repo,
  issue: number,
  assignees: readonly Actor[],
  title: string,
): RepairDispatcher {
  const target: DispatchTarget = { stage: "repair", reason: null, assignees };
  return {
    plan: () => planDispatch(scope, repo, issue, target),
    dispatch: async (assignee) => {
      await postStage(scope, repo, issue, target, assignee, title);
    },
  };
}
