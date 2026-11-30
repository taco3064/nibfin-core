import {
  type ActingClient,
  type Actor,
  dispatchWorkflow,
  nibfinRunTitle,
  nibfinWorkflowPrefix,
  type QueuedRun,
  readNotStartedRuns,
  readRunners,
  type Repo,
  type RunnerLabels,
  runnerLabel,
} from "../github/index.ts";
import { askForConsent } from "./consent.ts";
import type { HostJob } from "../host/job.ts";
import type { FixReason, RepairDispatcher } from "../stages/index.ts";
import { type HostPost, postHost, refusalOf } from "../stages/host-socket.ts";
import type { RouteTarget } from "./event-issues.ts";
import type { IssueRoute } from "./route.ts";

/** The execution repository's workflow that runs every route and stage Job. */
export const sharedRunnerWorkflow = "nibfin-shared-runner.yml";

/** What a route or post-stage run of the Actions route dispatches with. */
export interface ActionsScope {
  kind?: "actions";
  client: ActingClient;
  /** The execution repository (`NIBFIN_RUN_REPO`). */
  runRepo: Repo;
  /** This run's id (`NIBFIN_RUN_ID`); never counted as a waiting duplicate. */
  runId: number | undefined;
  log: (line: string) => void;
}

/**
 * What a Worker-route job dispatches with: every wake goes to the Worker through the
 * job socket (Proposal R4.32), which serializes each Issue and merges duplicate wakes
 * (R4.36). `job` is the running job; `post` replaces the socket call in tests.
 */
export interface WorkerScope {
  kind: "worker";
  client: ActingClient;
  socket: string;
  job: HostJob;
  log: (line: string) => void;
  post?: HostPost;
}

/** What a route or post-stage run dispatches with, under either route. */
export type DispatchScope = ActionsScope | WorkerScope;

const repoName = (repo: Repo) => `${repo.owner}/${repo.repo}`;

async function dispatch(
  scope: ActionsScope,
  title: string,
  inputs: Record<string, string>,
): Promise<void> {
  const url = await dispatchWorkflow(
    scope.client,
    scope.runRepo,
    sharedRunnerWorkflow,
    inputs,
  );
  scope.log(`Dispatched ${title}${url === undefined ? "" : `: ${url}`}`);
}

/** A wake `POST /jobs` sends to the Worker. */
interface JobWake {
  repo: Repo;
  issue: number;
  stage: string;
  reason?: string;
  assignee?: number;
}

/**
 * Sends `wake` to the Worker through the job socket and returns whether it queued
 * (`202`, a new or merged job). `200 ignored` (the Worker does not serve the
 * Assignee, an ordinary assignment, Proposal R4.22) and `404 REPO_NOT_REGISTERED` (a
 * repository this Worker does not handle) are logged, not errors. Any other answer
 * fails with the host's or the Worker's code (R1.14).
 */
async function postWake(scope: WorkerScope, wake: JobWake): Promise<boolean> {
  const name = `${repoName(wake.repo)}#${wake.issue} · ${wake.stage}`;
  const body = {
    repo: repoName(wake.repo),
    issue: wake.issue,
    stage: wake.stage,
    ...(wake.reason === undefined ? {} : { reason: wake.reason }),
    ...(wake.assignee === undefined ? {} : { assignee: wake.assignee }),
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
 * the Assignee runs only on that user's hosts, and the Worker answers `ignored` when it
 * does not serve them (Proposal R4.22). Returns whether the Worker queued it.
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
 * Dispatches a route run for the target; never deduplicated, so no wake is lost. An
 * Issue is sent as `issue`; a commit as `sha` and a branch as `branch`, each also as
 * `ref`, which names the run `Nibfin · <owner>/<repo>@<ref> · route` as the shared
 * runner does. Under the Worker route only an Issue is woken, with `reason` when given
 * (the commit signal of `runRoute`); a commit or branch is mapped to its Issues first.
 */
export async function dispatchRoute(
  scope: DispatchScope,
  repo: Repo,
  target: RouteTarget,
  reason?: string,
): Promise<void> {
  if (scope.kind === "worker") {
    if (!("issue" in target)) {
      throw new TypeError("The Worker route wakes only Issues");
    }
    await postWake(scope, { repo, issue: target.issue, stage: "route", reason });
    return;
  }
  const inputs = { stage: "route", repo: repoName(repo) };
  if ("issue" in target) {
    const title = nibfinRunTitle(repo, target.issue, "route");
    await dispatch(scope, title, { ...inputs, issue: String(target.issue) });
    return;
  }
  const [name, ref] = "sha" in target ? ["sha", target.sha] : ["branch", target.branch];
  const title = `${nibfinWorkflowPrefix} ${repoName(repo)}@${ref} · route`;
  await dispatch(scope, title, { ...inputs, [name]: ref, ref });
}

/** The Assignee a stage is dispatched to, and whether one of its runners is online. */
export interface ChosenAssignee {
  assignee: number;
  online: boolean;
}

/**
 * Chooses the Assignee to dispatch to (#739, Proposal R4.20–R4.22): going through
 * `assignees` in order, the first with an online runner labelled `nibfin-<user id>`
 * (exact match on the lowercased label); otherwise the first with any such runner;
 * otherwise `undefined`, an ordinary assignment.
 */
export function chooseAssignee(
  assignees: readonly number[],
  runners: readonly RunnerLabels[],
): ChosenAssignee | undefined {
  const runnersOf = (assignee: number) =>
    runners.filter((runner) => runner.labels.has(runnerLabel(assignee)));
  const online = assignees.find((assignee) =>
    runnersOf(assignee).some((runner) => runner.online),
  );
  if (online !== undefined) {
    return { assignee: online, online: true };
  }
  const any = assignees.find((assignee) => runnersOf(assignee).length > 0);
  return any === undefined ? undefined : { assignee: any, online: false };
}

/** What `planDispatch` plans for: a route's stage, or the repair agent (#778). */
export interface DispatchTarget {
  stage: IssueRoute["stage"] | "repair";
  reason: FixReason | null;
  assignees: readonly Actor[];
}

/**
 * What `planDispatch` found: `none` (no runner of any Assignee, an ordinary
 * assignment), `waiting` (a run with the title has not started yet), `consent`
 * (`pause` and the consent comments were just written) or `ready` (dispatch to
 * `assignee`).
 */
export type DispatchPlan =
  | { kind: "none" }
  | { kind: "waiting"; runId: number }
  | { kind: "consent" }
  | { kind: "ready"; assignee: number };

/** A run of the execution repository with `title` that has not started, not this run. */
export async function findWaitingRun(
  scope: ActionsScope,
  title: string,
): Promise<QueuedRun | undefined> {
  return (await readNotStartedRuns(scope.client, scope.runRepo)).find(
    (run) => run.id !== scope.runId && run.title === title,
  );
}

/**
 * Plans the dispatch of `target`'s stage for the Issue (#739): it lists the execution
 * repository's self-hosted runners and, in GitHub's Assignee order, takes the first
 * Assignee with an online runner labelled `nibfin-<user id>` (case-insensitive, busy
 * or not), else the first with any such runner (the Job queues until one is online).
 * Without one the Issue is an ordinary assignment (`none`): nothing more is read and
 * nothing is written. It is `waiting` when a run of the execution repository that has
 * not started (`requested`, `waiting`, `pending`, `queued`) already has its title,
 * even if another Assignee would now be chosen; a waiting run keeps its runner label
 * and reads GitHub when it starts. Running runs never count. Then it asks for consent
 * (#721): when an Assignee other than the execution repository's owner has no Nibfin
 * comment `consent-<user id>` on the Issue yet, it adds `pause` and writes those
 * comments (`consent`); removing `pause` is the go-ahead. The check comes after the
 * waiting-run check so a queued run is never paused under itself. Otherwise `ready`.
 * Under the Worker route the plan is `planWorker`'s.
 */
export async function planDispatch(
  scope: DispatchScope,
  repo: Repo,
  issue: number,
  target: DispatchTarget,
): Promise<DispatchPlan> {
  const name = `${repoName(repo)}#${issue}`;
  if (scope.kind === "worker") {
    return planWorker(scope, name, target);
  }
  const ids = target.assignees.map((assignee) => assignee.id);
  const chosen = chooseAssignee(ids, await readRunners(scope.client, scope.runRepo));
  if (chosen === undefined) {
    scope.log(
      `${name}: no runner of the execution repository has the label nibfin-<id> ` +
        `of any Assignee (${ids.join(", ")}); an ordinary assignment, nothing dispatched`,
    );
    return { kind: "none" };
  }
  scope.log(
    chosen.online
      ? `${name}: Assignee ${chosen.assignee} has an online runner`
      : `${name}: Assignee ${chosen.assignee} has only offline runners; ` +
          "the Job queues until one is online",
  );
  const title = nibfinRunTitle(repo, issue, target.stage);
  const waiting = await findWaitingRun(scope, title);
  if (waiting !== undefined) {
    scope.log(`Not dispatching ${title}: run ${waiting.id} is waiting to start`);
    return { kind: "waiting", runId: waiting.id };
  }
  if (await askForConsent(scope, { ...repo, number: issue }, target.assignees)) {
    return { kind: "consent" };
  }
  return { kind: "ready", assignee: chosen.assignee };
}

/**
 * The Worker-route plan (Proposal R4.20): only the first Assignee counts, and without
 * one nothing is dispatched (the route reports `no-assignee`). Runners, waiting runs
 * and consent are not read: the Worker merges duplicates, and the job asks for
 * consent when it starts on the Assignee's own host.
 */
function planWorker(scope: WorkerScope, name: string, target: DispatchTarget) {
  const first = target.assignees.at(0);
  if (first === undefined) {
    scope.log(`${name}: no Assignee; nothing dispatched`);
    return { kind: "none" } as const;
  }
  return { kind: "ready", assignee: first.id } as const;
}

/**
 * The reason a Worker-route stage is sent with: the stage's own, and for `finish` of
 * the Issue whose job carries the commit signal `commit:<sha>`, that signal, so the
 * finish job knows the merge's push runs.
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
): Promise<boolean> {
  const reason = workerReason(scope, repo, issue, target);
  return postWake(scope, { repo, issue, stage: target.stage, reason, assignee });
}

/** Dispatches `target`'s stage for the Issue to `assignee`, as `planDispatch` chose. */
export async function dispatchPlanned(
  scope: DispatchScope,
  repo: Repo,
  issue: number,
  target: DispatchTarget,
  assignee: number,
): Promise<void> {
  if (scope.kind === "worker") {
    await postStage(scope, repo, issue, target, assignee);
    return;
  }
  await dispatch(scope, nibfinRunTitle(repo, issue, target.stage), {
    stage: target.stage,
    repo: repoName(repo),
    issue: String(issue),
    reason: target.reason ?? "",
    assignee: String(assignee),
  });
}

/**
 * Dispatches the stage of `route` for the Issue to one of its Assignees (#739): it
 * plans the dispatch (`planDispatch`) and dispatches only when the plan is `ready`.
 * Returns whether it dispatched; under the Worker route, whether the Worker queued
 * the job (a new or merged one).
 */
export async function dispatchStage(
  scope: DispatchScope,
  repo: Repo,
  issue: number,
  route: IssueRoute,
): Promise<boolean> {
  const plan = await planDispatch(scope, repo, issue, route);
  if (plan.kind !== "ready") {
    return false;
  }
  if (scope.kind === "worker") {
    return postStage(scope, repo, issue, route, plan.assignee);
  }
  await dispatchPlanned(scope, repo, issue, route, plan.assignee);
  return true;
}

/**
 * The repair stage's dispatcher for the Issue (#778): plans and dispatches the
 * `repair` stage to one of `assignees`, and finds a repair run of the Issue that has
 * not started. Under the Worker route there is no such run to find: the Worker merges
 * a repeated repair job into the queued one (Proposal R4.36).
 */
export function repairDispatcher(
  scope: DispatchScope,
  repo: Repo,
  issue: number,
  assignees: readonly Actor[],
): RepairDispatcher {
  const target: DispatchTarget = { stage: "repair", reason: null, assignees };
  return {
    plan: () => planDispatch(scope, repo, issue, target),
    dispatch: (assignee) => dispatchPlanned(scope, repo, issue, target, assignee),
    waitingRun: async () =>
      scope.kind === "worker"
        ? undefined
        : (await findWaitingRun(scope, nibfinRunTitle(repo, issue, "repair")))?.id,
  };
}
