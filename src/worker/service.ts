// The state and operations of one App installation inside its Durable Object, which
// serializes every change to the installation's queue. It stores jobs, hosts,
// registrations and records and answers the requests and host messages; it keeps no
// record of the installation or its account (Proposal R2.12). The hosts' sockets
// (`host-sockets.ts`), pushing and taking back jobs (`dispatch.ts`), the `/status`
// answer (`answers.ts`), the checks of a job's request (`job-body.ts`) and of the caller
// (`identify.ts`), the job a host asks about and the token it may get (`job-token.ts`),
// its Proposal (`job-proposal.ts`) and the App's bot account (`bot.ts`) have their own
// modules.
import type { HostSocket } from "cloudflare:workers";
import { aliveMessage } from "./alive.ts";
import {
  pruneRecords,
  type Sources,
  statusAnswer,
  type Viewer,
} from "./answers.ts";
import { keptBot } from "./bot.ts";
import { runnerOf } from "./command.ts";
import type { Config } from "./config.ts";
import { Dispatch } from "./dispatch.ts";
import {
  commandAnswer,
  finishCommand,
  issueCommand,
  settleCommands,
  startCommand,
} from "./host-commands.ts";
import { decideDelivery, defaultBranchPush, isRepoName } from "./events.ts";
import { installationAccount, installationOf } from "./github-app.ts";
import { repoAccess } from "./github-user.ts";
import type { GitHubDeps } from "./github.ts";
import {
  type Attachment,
  attachmentOf,
  closeQuietly,
  slotsOf,
  stationMessage,
  stationOf,
  verificationOf,
  verifyOnlyOf,
} from "./host-messages.ts";
import { waitingJobsOf } from "./station-waits.ts";
import { wholeOf } from "./station-whole.ts";
import { checkInByCode, hostList, namedHost, newCode } from "./host-owner.ts";
import { HostSockets } from "./host-sockets.ts";
import {
  checkIn,
  type HostRecord,
  hostName,
  hostOfKey,
  listHosts,
  removeHost,
} from "./hosts.ts";
import { bearer, json, log, readBody, WorkerError } from "./http.ts";
import { identify, isAdminHost, reachingUser, userToken } from "./identify.ts";
import { initAnswer, type InitStep } from "./init.ts";
import { jobResult, wakeOfBody } from "./job-body.ts";
import { proposalOfJob } from "./job-proposal.ts";
import { jobToken, ownJob, requireListed, tokenJob } from "./job-token.ts";
import {
  hostKey,
  jobKey,
  stopKey,
  stopPrefix,
  suspendedKey,
} from "./keys.ts";
import { liveSummary, OwnerAccount } from "./live.ts";
import { ruleRoute } from "./proposal/routes.ts";
import {
  forgetLimit,
  limitKeys,
  markPushed,
  type Round,
  runRound,
} from "./offline-limit.ts";
import type { ProposalContext } from "./proposal/index.ts";
import { locked, repoRemovals } from "./proposal/store.ts";
import {
  isLight,
  isStarted,
  type Job,
  recordOf,
  requeued,
  type Wake,
} from "./queue.ts";
import {
  isRegistered,
  isRegisteredBy,
  allRepos,
  correctRepoId,
  register,
  registrationKeys,
  repoName,
  reposOf,
  requireWritable,
  unregister,
} from "./registry.ts";
import type { InstallationState } from "./removal.ts";
import type { SocketPlatform } from "./socket.ts";
import type { Usage } from "./usage.ts";
import { checkStageLimits, dropLineLimit, setLineLimit } from "./verify-limit.ts";
import { removeDone, stopVerification } from "./verify-stop.ts";

export class Service {
  private readonly ctx: InstallationState;
  private readonly config: Config;
  private readonly deps: GitHubDeps;
  private readonly sockets: SocketPlatform;
  private readonly hostSockets: HostSockets;
  private readonly dispatch: Dispatch;
  private readonly owner: OwnerAccount;
  private readonly usage: Usage | undefined;

  constructor(
    ctx: InstallationState,
    config: Config,
    deps: GitHubDeps,
    sockets: SocketPlatform,
    owner = new OwnerAccount(),
    usage?: Usage,
  ) {
    this.owner = owner;
    this.usage = usage;
    this.ctx = ctx;
    this.config = config;
    this.deps = deps;
    this.sockets = sockets;
    const now = () => deps.now();
    this.hostSockets = new HostSockets(ctx, now);
    this.dispatch = new Dispatch(ctx.storage, now, this.hostSockets);
  }

  private get storage() {
    return this.ctx.storage;
  }

  /** Who the request's user token belongs to in `installation` (see `identify.ts`). */
  private identify(
    installation: number,
    request: Request,
    options?: { admin: boolean },
  ) {
    return identify(this.config, this.deps, request, installation, options);
  }

  /**
   * What the projects' functions need, with the request's user token. A new Proposal
   * version is announced after the answer. The one subrequest already counted is the
   * forward that brought the request to this object.
   */
  proposalContext(installation: number, request: Request): ProposalContext {
    const { storage, deps, config } = this;
    const later = (work: Promise<unknown>) => this.ctx.waitUntil(work);
    const token = bearer(request);
    const requests = { used: 1 };
    return { storage, deps, installation, token, config, later, requests };
  }

  /** The host of the request's host key. */
  async host(request: Request): Promise<HostRecord> {
    return hostOfKey(this.storage, bearer(request));
  }

  /** Starts what the queue allows on the connected hosts. */
  pump(): Promise<void> {
    return this.dispatch.pump();
  }

  /**
   * Checks the wait limits of the verification stages (R3.79), before the take-back,
   * and moves the queue on for what that queued. `reported` is the job whose end the
   * event reports.
   */
  private async checkLimits(reported?: string): Promise<void> {
    const send = (host: string, id: string) => this.hostSockets.stop(host, id);
    if (await checkStageLimits(this.storage, this.deps.now(), send, reported)) {
      await this.pump();
    }
  }

  /**
   * Starts a round of reads of repositories' offline limits in the background, after
   * the event's own work (see `offline-limit.ts`). With `settle` false the round only
   * stores what it reads.
   */
  private readLimitsLater(
    event: Pick<Round, "hostId" | "repo">,
    settle = true,
  ): void {
    const settling = {
      pass: () => this.dispatch.takeBack(),
      release: (wanted: (job: Job) => boolean) => this.dispatch.release(wanted),
    };
    this.ctx.waitUntil(runRound({
      storage: this.storage,
      config: this.config,
      deps: this.deps,
      connected: () => this.hostSockets.onlineIds(),
      jobs: () => this.dispatch.jobs(),
      ...(settle ? { settling } : {}),
      ...event,
    }));
  }

  /**
   * A host socket closed or failed. It stops counting, and a host left without a
   * counted socket is recorded as offline: since now, or since its last sign of life
   * when the socket was already silent. Nothing is taken back here.
   */
  async closed(socket: HostSocket): Promise<void> {
    const attachment = attachmentOf(socket);
    if (attachment === undefined) {
      return;
    }
    const { hostId, userId, slots } = attachment;
    const since = slots !== undefined && this.hostSockets.isSilent(socket, attachment)
      ? this.hostSockets.lastLife(socket, attachment)
      : this.deps.now();
    const uncounted: Attachment = { hostId, userId };
    socket.serializeAttachment(uncounted);
    const online = await this.hostSockets.connected();
    if (!online.some((host) => host.id === hostId)) {
      await this.hostSockets.markOffline(hostId, since);
    }
  }

  /** `POST /webhook`, after the Worker checked its signature. */
  async webhook(installation: number, request: Request): Promise<Response> {
    const eventName = request.headers.get("x-github-event") ?? "";
    const text = await request.text();
    let payload: unknown;
    let parsed = true;
    try {
      payload = JSON.parse(text);
    } catch {
      parsed = false;
    }
    const followed = await this.follow(installation, eventName, payload);
    if (followed !== undefined) {
      return followed;
    }
    await this.followRepoId(payload);
    // Before the take-back, so that a push which raises a limit is not followed by a
    // take-back with the old one.
    const pushed = defaultBranchPush(eventName, payload);
    let stopped = false;
    if (pushed !== undefined) {
      await markPushed(this.storage, pushed);
      // Also before the take-back, which would queue a stage of an older commit again.
      const push = { repo: pushed, payload, now: this.deps.now() };
      stopped = await stopVerification(this.storage, push, (host, id) =>
        this.hostSockets.stop(host, id));
    }
    // After the push's stops, so that an interrupted stage is never called timed out.
    await this.checkLimits();
    await this.dispatch.takeBack();
    // For a push that wakes nothing itself, so the pass queued with a stop starts.
    if (stopped) {
      await this.pump();
    }
    try {
      if (!parsed) {
        throw new WorkerError(400, "WEBHOOK_PAYLOAD_INVALID", "The payload is not JSON");
      }
      return await this.wake(eventName, payload);
    } finally {
      const registered = pushed !== undefined &&
        (await isRegistered(this.storage, pushed));
      this.readLimitsLater(registered ? { repo: pushed } : {});
    }
  }

  /**
   * Keeps the ids of the registrations of the delivery's repository current, before
   * anything is taken back or started for it.
   */
  private async followRepoId(payload: unknown): Promise<void> {
    const { repository } = (payload ?? {}) as {
      repository?: { id?: unknown; full_name?: unknown } | null;
    };
    const { id, full_name: repo } = repository ?? {};
    if (Number.isSafeInteger(id) && isRepoName(repo)) {
      await correctRepoId(this.storage, repo, id as number);
    }
  }

  /**
   * What a delivery about the installation itself does, before anything is read or
   * moved for it; undefined for any other delivery.
   */
  private async follow(
    installation: number,
    eventName: string,
    payload: unknown,
  ): Promise<Response | undefined> {
    const { action, repositories_removed: removed } = (payload ?? {}) as {
      action?: unknown;
      repositories_removed?: unknown;
    };
    if (eventName === "installation") {
      if (action === "deleted") {
        return this.removeInstallation(installation);
      }
      if (action === "suspend" || action === "unsuspend") {
        return this.followSuspension(installation, action === "suspend");
      }
      log("EVENT_IGNORED", { event: eventName });
      return json(200, { state: "ignored", code: "EVENT_IGNORED" });
    }
    if (eventName === "installation_repositories" && action === "removed") {
      return this.withdraw(Array.isArray(removed) ? removed : []);
    }
    return undefined;
  }

  /**
   * Deletes everything kept for the installation and closes its hosts (R2.14). The
   * daily usage counts stay (R2.16), so what is not yet counted is counted first.
   */
  private async removeInstallation(installation: number): Promise<Response> {
    await this.usage?.flush(this.storage, installation, this.deps.now());
    await this.ctx.remove();
    for (const socket of this.ctx.getWebSockets()) {
      closeQuietly(socket, 4001, "HOST_KEY_INVALID");
    }
    log("INSTALLATION_REMOVED", { installation });
    return json(200, { state: "removed" });
  }

  /**
   * Stops or resumes dispatch as GitHub says the installation is now, so that
   * deliveries out of order or repeated still end in the truth. When GitHub cannot be
   * read, the delivery's action counts: `said` is whether it says suspended.
   */
  private async followSuspension(
    installation: number,
    said: boolean,
  ): Promise<Response> {
    let suspended = said;
    try {
      const { config, deps } = this;
      const account = await installationAccount(deps, config, installation);
      suspended = account.suspended_at !== null;
    } catch (error) {
      const code = error instanceof WorkerError ? error.code : "WORKER_FAILED";
      if (code === "INSTALLATION_UNKNOWN") {
        return this.removeInstallation(installation);
      }
      log("SUSPENSION_UNREADABLE", { error: code });
    }
    if (suspended) {
      await this.storage.put(suspendedKey, true);
    } else {
      await this.storage.delete(suspendedKey);
    }
    // While suspended this starts nothing and tells the hosts that nothing waits.
    await this.pump();
    log(suspended ? "INSTALLATION_SUSPENDED" : "INSTALLATION_RESUMED");
    return json(200, { state: suspended ? "suspended" : "resumed" });
  }

  /**
   * Removes every registration and queued job of the repositories that left the
   * installation (R5.61), with what was read of their offline limits, and takes them
   * out of their projects (R14.5). Started jobs are left to end or be taken back.
   */
  private async withdraw(removed: readonly unknown[]): Promise<Response> {
    const repos = removed.flatMap((item) => {
      const name = (item as { full_name?: unknown } | null)?.full_name;
      const [owner, repo, ...rest] = typeof name === "string" ? name.split("/") : [];
      try {
        if (repo !== undefined && rest.length === 0) {
          return [repoName(owner, repo).toLowerCase()];
        }
      } catch {
        // Not a repository name, so nothing is stored under it.
      }
      log("REPO_UNKNOWN", { event: "installation_repositories" });
      return [];
    });
    const keys: string[] = [];
    for (const repo of repos) {
      keys.push(
        ...(await registrationKeys(this.storage, repo)),
        ...(await limitKeys(this.storage, repo)),
      );
    }
    const gone = new Set(repos);
    for (const job of await this.dispatch.jobs()) {
      if (!isStarted(job) && gone.has(job.repo.toLowerCase())) {
        keys.push(jobKey(job.id));
      }
    }
    // A project holds a repository by its id.
    const ids = removed.flatMap((item) => {
      const id = (item as { id?: unknown } | null)?.id;
      return typeof id === "number" ? [id] : [];
    });
    await locked(this.storage, async () => {
      const detach = await repoRemovals(this.storage, ids);
      // Issued without an `await` between them, so storage applies all or none.
      await Promise.all([...keys.map((key) => this.storage.delete(key)), ...detach()]);
    });
    log("REPOS_WITHDRAWN", { repos: repos.length });
    await this.pump();
    return json(200, { state: "withdrawn", repos: repos.length });
  }

  /** What a delivery with a JSON payload does after the take-back. */
  private async wake(eventName: string, payload: unknown): Promise<Response> {
    const decision = await decideDelivery(eventName, payload, {
      isRegistered: (repo) => isRegistered(this.storage, repo),
      isAccepted: (userId, repo) => isRegisteredBy(this.storage, repo, userId),
    });
    if (decision.state === "ignored") {
      const { code, repo } = decision;
      log(code, { event: eventName, ...(repo === undefined ? {} : { repo }) });
      return json(200, { state: "ignored", code });
    }
    return this.queue(decision.wake);
  }

  private async queue(wake: Wake): Promise<Response> {
    const result = await this.dispatch.enqueue(wake);
    log(result.state === "queued" ? "JOB_QUEUED" : "JOB_MERGED", {
      repo: wake.repo,
      stage: wake.stage,
      id: result.id,
    });
    await this.pump();
    return json(202, result);
  }

  /**
   * `POST /jobs`: Core's wake of an Issue after a stage (R4.32), or of a
   * repository's verification job. The repository must be registered; an agent job
   * needs a first Assignee who registered it, and a job with any other known first
   * Assignee is ignored (R4.20, R4.22). A limited station wakes only the
   * repositories of its list.
   */
  async addJob(request: Request, host: HostRecord): Promise<Response> {
    const body = await readBody(request);
    await this.checkLimits();
    await this.dispatch.takeBack();
    try {
      return await this.wakeIssue(body, host);
    } finally {
      this.readLimitsLater({});
    }
  }

  private async wakeIssue(
    body: Record<string, unknown>,
    host: HostRecord,
  ): Promise<Response> {
    const wake = wakeOfBody(body);
    const { repo, stage, assignee } = wake;
    await requireListed(this.storage, host, repo);
    if (!(await isRegistered(this.storage, repo))) {
      throw new WorkerError(404, "REPO_NOT_REGISTERED", `${repo} is not registered`);
    }
    const knownUser = typeof assignee === "number";
    const served = knownUser && (await isRegisteredBy(this.storage, repo, assignee));
    if ((knownUser || !isLight(stage)) && !served) {
      log("ASSIGNEE_NOT_SERVED", { repo, stage });
      return json(200, { state: "ignored", code: "ASSIGNEE_NOT_SERVED" });
    }
    return this.queue(wake);
  }

  /**
   * `POST /jobs/{id}/done`: the host's ack. The job leaves the queue, its record is
   * kept for 24 hours (R4.58) and the queue moves on. An id that is unknown or
   * already done answers done again, so the host can simply resend. A job taken back
   * from the host is unknown under its old id, so the report changes nothing (R4.62);
   * it acknowledges the host's stop notice for that id.
   */
  async done(request: Request, host: HostRecord, id: string): Promise<Response> {
    const { result } = await readBody(request);
    await this.checkLimits(id);
    await this.dispatch.takeBack();
    try {
      return await this.finish(host, id, result);
    } finally {
      this.readLimitsLater({});
    }
  }

  private async finish(host: HostRecord, id: string, value: unknown): Promise<Response> {
    const result = jobResult(value);
    if ((await this.storage.get<Job>(jobKey(id))) === undefined) {
      await this.storage.delete(stopKey(host.id, id));
      return json(200, { state: "done" });
    }
    const job = await ownJob(this.storage, host, id);
    const now = this.deps.now();
    const record = recordOf(job, host, result, now);
    await removeDone(this.storage, job, record, now);
    const uninstalled = result === "APP_NOT_INSTALLED";
    if (
      job.stage === "verify" && job.verifyStage === undefined &&
      (result === "success" || uninstalled)
    ) {
      await dropLineLimit(this.storage, job, uninstalled);
    }
    await pruneRecords(this.storage, now);
    log("JOB_DONE", { id, stage: job.stage, result });
    await this.pump();
    return json(200, { state: "done" });
  }

  /**
   * `POST /jobs/{id}/limit`: in how many minutes the verification pass that runs on
   * this host wants the line of its repository looked at again (R3.79).
   */
  async limit(request: Request, host: HostRecord, id: string): Promise<Response> {
    const { minutes } = await readBody(request);
    if (!(Number.isSafeInteger(minutes) && (minutes as number) >= 1)) {
      throw new WorkerError(400, "JOB_INVALID", "minutes is not a positive integer");
    }
    const job = await ownJob(this.storage, host, id);
    if (job.stage !== "verify" || job.verifyStage !== undefined) {
      const message = "Only a pass over a verification line sets its limit";
      throw new WorkerError(400, "JOB_INVALID", message);
    }
    await setLineLimit(this.storage, job, minutes as number, this.deps.now());
    return json(200, { state: "limit" });
  }

  /**
   * `POST /jobs/{id}/token`: an installation token for a job that runs on this host,
   * covering the job's repository and the repositories the host's user registered in
   * this installation, and no other repository (R4.33), with the App's
   * bot account (R4.60). A host registered with a code without a list gets one only
   * for a verification stage, narrowed to what that does (see `stageToken`), and a
   * limited station one that covers only repositories it serves (see `jobToken`). The
   * token is neither stored nor logged.
   */
  async token(installation: number, host: HostRecord, id: string): Promise<Response> {
    // With the known limits only: a read would add to this request's GitHub calls.
    await this.dispatch.takeBack();
    const job = await tokenJob(this.storage, host, id);
    const { storage, config, deps } = this;
    const { token, expires_at, slug, repos, limited } =
      await jobToken({ storage, config, deps, installation }, host, job);
    const bot = await keptBot(storage, deps, token, slug);
    log("TOKEN_MINTED", { id, repo: job.repo, repos, bot: bot.login });
    if (limited !== undefined) {
      log("TOKEN_REPOS_LIMITED", { id, repo: job.repo, ...limited });
    }
    // Another event may have taken the job back while GitHub was answering.
    await tokenJob(this.storage, host, id);
    return json(200, { token, expires_at, bot });
  }

  /** `GET /jobs/{id}/proposal` (see `job-proposal.ts`). */
  async proposal(
    installation: number,
    host: HostRecord,
    id: string,
  ): Promise<Response> {
    const { storage, config, deps } = this;
    const context = { storage, config, deps, installation };
    return json(200, await proposalOfJob(context, host, id));
  }

  /** Where the `/status` answer reads from. */
  private get sources(): Sources {
    return {
      storage: this.storage,
      jobs: () => this.dispatch.jobs(),
      connected: () => this.hostSockets.connected(),
    };
  }

  /** `GET /status` with a host key, as far as the host's user may see it. */
  async status(installation: number, host: HostRecord): Promise<Response> {
    const { config, deps } = this;
    const admin = await isAdminHost(config, deps, installation, host);
    return this.statusFor({ userId: host.userId, admin });
  }

  /**
   * `GET /status` with a user token, as far as that user may see it. A failed read of
   * the admin role is an error, as for `GET /hosts`, not the member's view.
   */
  async userStatus(installation: number, request: Request): Promise<Response> {
    const { user, isAdmin } = await this.identify(installation, request);
    return this.statusFor({ userId: user.id, admin: await isAdmin() });
  }

  /**
   * The `/status` answer (see `statusAnswer`) as `viewer` may see it. It starts and
   * takes back no job. The reads of offline limits it starts in the background show in
   * a later answer.
   */
  private async statusFor(viewer: Viewer): Promise<Response> {
    const answer = await statusAnswer(this.sources, () => this.deps.now(), viewer);
    this.readLimitsLater({}, false);
    return json(200, answer);
  }

  /**
   * `GET /live`, which only the Worker's entry sends: the summary of this installation
   * (see `live.ts`), or nothing when its account cannot be read or is no user. It
   * starts and takes back no job.
   */
  async live(installation: number): Promise<Response> {
    const { config, deps } = this;
    const account = await this.owner.read(deps, config, installation);
    if (account?.type !== "User") {
      if (account !== undefined) {
        log("LIVE_INSTALLATION_NOT_PERSONAL");
      }
      return json(200, {});
    }
    const jobs = await this.dispatch.jobs();
    const connected = await this.hostSockets.connected();
    return json(200, await liveSummary(this.storage, jobs, connected, account.id));
  }

  /**
   * `POST /hosts`: registers a host and returns its new key once. With a registration
   * `code` in the body it needs no user token; otherwise the host is the token user's.
   */
  async checkIn(installation: number, request: Request): Promise<Response> {
    const body = await readBody(request);
    if (typeof body.code === "string") {
      const name = hostName(body.name);
      const now = this.deps.now();
      const { response, limited } =
        await checkInByCode(this.storage, body.code, name, now);
      if (limited) {
        // Who may run a queued job changed. Nothing is started here.
        await this.dispatch.tellWaiting();
      }
      return response;
    }
    const { user } = await this.identify(installation, request);
    const name = hostName(body.name);
    const release = (id: string) => this.hostSockets.release(id);
    const { host, key, released } =
      await checkIn(this.storage, user, name, this.deps.now(), { release });
    log("HOST_CHECKED_IN", { host: name, login: user.login });
    if (released) {
      // The repositories of the station may be served as before again.
      await this.pump();
    } else {
      this.hostSockets.closeHost(host.id, 4001, "HOST_KEY_REPLACED");
    }
    return json(201, { host: name, key });
  }

  /** `POST /hosts/codes`, for an installation admin. */
  async createHostCode(installation: number, request: Request): Promise<Response> {
    const { user } = await this.identify(installation, request, { admin: true });
    const { repos } = await readBody(request);
    const { storage, config, deps } = this;
    return newCode({ storage, config, deps, installation }, user, repos);
  }

  /** `GET /hosts`: the user's own hosts, and for the admin every registered host. */
  async hosts(installation: number, request: Request): Promise<Response> {
    const { user, isAdmin } = await this.identify(installation, request);
    const owner = (await isAdmin()) ? undefined : user.id;
    return hostList(this.storage, await this.hostSockets.onlineIds(), owner);
  }

  /**
   * `POST /hosts/{user_id}/{name}/commands`: a command for the token user's own host
   * (see `host-commands.ts`).
   */
  async issueCommand(
    installation: number,
    request: Request,
    userId: string,
    name: string,
  ): Promise<Response> {
    const { user } = await this.identify(installation, request);
    const host = { userId, name };
    const now = this.deps.now();
    return issueCommand(this.storage, this.hostSockets, now, user, host, request);
  }

  /** `GET /commands/{id}`: the token user's own command and its result. */
  async command(
    installation: number,
    request: Request,
    id: string,
  ): Promise<Response> {
    const { user } = await this.identify(installation, request);
    return commandAnswer(this.storage, this.deps.now(), user, id);
  }

  /** `POST /hosts/commands/{id}/started`: when `host`'s runner started a command. */
  commandStarted(request: Request, host: HostRecord, id: string): Promise<Response> {
    return startCommand(this.storage, this.deps.now(), host, id, request);
  }

  /** `POST /hosts/commands/{id}/done`: the result of a command sent to `host`. */
  commandDone(request: Request, host: HostRecord, id: string): Promise<Response> {
    return finishCommand(this.storage, this.deps.now(), host, id, request);
  }

  /**
   * `DELETE /hosts/{user_id}/{name}`: a user revokes their own host, and the
   * installation's admin any of its hosts, with the same effects as the host revoking
   * itself (R5.99).
   */
  async revokeHost(
    installation: number,
    request: Request,
    userId: string,
    name: string,
  ): Promise<Response> {
    const { user, isAdmin } = await this.identify(installation, request);
    if (userId !== String(user.id) && !(await isAdmin())) {
      const message = `${user.login} may revoke only their own hosts`;
      throw new WorkerError(403, "NOT_ADMIN", message);
    }
    return this.revoke(await namedHost(this.storage, userId, name), false);
  }

  /**
   * `DELETE /hosts/self` and a user's or admin's revoke: revokes the host's key at once
   * (R6.33), closes its sockets, puts its unfinished jobs back at their original place
   * in the queue, drops its stop notices and ends its pending commands. `bySelf` says
   * that the host asked with its own key.
   */
  async revoke(host: HostRecord, bySelf: boolean): Promise<Response> {
    await removeHost(this.storage, host);
    this.hostSockets.closeHost(host.id, 4001, "HOST_KEY_INVALID");
    for (const job of await this.dispatch.jobs()) {
      if (job.host === host.id) {
        await this.storage.put(jobKey(job.id), requeued(job));
      }
    }
    const notices = await this.storage.list<string>({ prefix: stopPrefix(host.id) });
    for (const key of notices.keys()) {
      await this.storage.delete(key);
    }
    await settleCommands(this.storage, this.deps.now(), host.id, bySelf);
    log("HOST_REVOKED", { host: host.name });
    await this.pump();
    return json(200, { state: "revoked" });
  }

  /** `GET /hosts/connect`: the host's WebSocket, kept across hibernation. */
  connect(request: Request, host: HostRecord): Response {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      throw new WorkerError(426, "UPGRADE_REQUIRED", "Connect with a WebSocket");
    }
    const [client, server] = this.sockets.pair();
    this.ctx.acceptWebSocket(server, [host.id]);
    const attachment: Attachment = { hostId: host.id, userId: host.userId };
    server.serializeAttachment(attachment);
    log("HOST_CONNECTED", { host: host.name });
    return this.sockets.upgrade(client);
  }

  /**
   * A host message. `hello` declares the runner that takes the owner's commands, if
   * the host has one, and the host's shared job count with its providers
   * (`station`; an older host sends only its slots per provider), its verification
   * slots and, with `verifyOnly`, that it takes only verification stages, and, with
   * `waiting`, that it takes notices of waiting jobs; a host sends
   * it again when its slots change. Jobs offline past
   * their known limit are taken back first, while this socket does not count yet, so
   * that a late reconnect does not continue them; the host's remaining jobs are no
   * longer offline. One whose limit is not known after more than a minute offline is
   * held back until its repository is read in the background, and is then taken back
   * or sent. Then the host's other (half-open) sockets are closed, a host that can send
   * signs of life is told that this Worker takes them, it is told to stop every job
   * taken back from it (R4.62), every other job started on it and not done is sent
   * again once (R4.56), and the queue moves on, which tells the host what waits. A host
   * revoked meanwhile or any other
   * message closes the socket; the signs themselves are answered by Cloudflare and
   * never get here.
   */
  async message(socket: HostSocket, data: string | ArrayBuffer): Promise<void> {
    const attachment = attachmentOf(socket);
    const record = attachment === undefined
      ? undefined
      : await this.storage.get<HostRecord>(hostKey(attachment.hostId));
    if (attachment === undefined || record === undefined) {
      closeQuietly(socket, 4001, "HOST_KEY_INVALID");
      return;
    }
    let value: unknown;
    try {
      value = typeof data === "string" ? JSON.parse(data) : undefined;
    } catch {
      value = undefined;
    }
    const message = (value ?? {}) as {
      type?: unknown;
      slots?: unknown;
      station?: unknown;
      verification?: unknown;
      alive?: unknown;
      verifyOnly?: unknown;
      runner?: unknown;
      waiting?: unknown;
      waitingJobs?: unknown;
      whole?: unknown;
    };
    const slots = message.type === "hello" ? slotsOf(message.slots) : undefined;
    const station = stationOf(message.station);
    const verification = verificationOf(message.verification);
    const verifyOnly = verifyOnlyOf(message.verifyOnly);
    const runner = runnerOf(message.runner);
    if (
      slots === undefined || station === undefined || verification === undefined ||
      verifyOnly === undefined || runner === undefined
    ) {
      log("HOST_MESSAGE_INVALID", { host: attachment.hostId });
      closeQuietly(socket, 1008, "HOST_MESSAGE_INVALID");
      return;
    }
    await this.checkLimits();
    await this.dispatch.takeBack();
    const { hostId } = attachment;
    await this.dispatch.hostBack(hostId);
    const alive = message.alive === true;
    const helloAt = this.deps.now();
    const said: Attachment = { ...attachment, slots, verification, helloAt, alive };
    said.takesNotices = message.waiting === true;
    // So that the pump below answers every `hello` with what waits now.
    delete said.notified;
    delete said.station;
    if (station !== null) {
      said.station = station;
    }
    delete said.verifyOnly;
    if (verifyOnly) {
      said.verifyOnly = true;
    }
    delete said.runner;
    if (runner !== null) {
      said.runner = runner;
    }
    // An undefined value is not stored with the socket.
    said.waitingJobs = waitingJobsOf(message.waitingJobs);
    said.whole = wholeOf(message.whole);
    socket.serializeAttachment(said);
    this.hostSockets.closeHost(hostId, 4000, "HOST_RECONNECTED", socket);
    if (alive) {
      try {
        socket.send(aliveMessage);
      } catch {
        // The host never gets the offer, so the socket goes silent and is dropped.
      }
    }
    if (record.repos !== undefined) {
      try {
        socket.send(stationMessage);
      } catch {
        // The station's next `hello` is answered with it again.
      }
    }
    // Stops go before jobs, so a host ends an old run before it gets its successor.
    const prefix = stopPrefix(hostId);
    for (const id of (await this.storage.list<string>({ prefix })).values()) {
      this.hostSockets.sendStop(socket, id);
    }
    for (const job of await this.dispatch.jobs()) {
      if (job.host === hostId && job.away === undefined) {
        this.hostSockets.send(socket, job);
      }
    }
    await this.pump();
    this.readLimitsLater({ hostId });
  }

  /**
   * `PUT /repos/{owner}/{repo}`: records that the user uses Nibfin in the repository
   * (`init`, R5.35). The user must reach the installation and may write to the
   * repository under that very name (admin rights are not needed, R5.87), and the
   * installation must cover it. Nothing is written unless all of that holds.
   */
  async register(
    installation: number,
    request: Request,
    owner: string,
    name: string,
  ): Promise<Response> {
    const repo = repoName(owner, name);
    const token = userToken(request);
    const user = await reachingUser(this.deps, token, installation);
    const repoId = await this.checkRepo(installation, token, repo);
    await register(this.storage, repo, user, this.deps.now(), repoId);
    // Who may run a queued job changed. Nothing is started here.
    await this.dispatch.tellWaiting();
    this.readLimitsLater({ repo }, false);
    return json(200, { state: "registered", repo });
  }

  /**
   * Refuses a `repo` the user token may not register in `installation`, and answers
   * GitHub's id of it.
   */
  private async checkRepo(
    installation: number,
    token: string,
    repo: string,
  ): Promise<number | undefined> {
    const access = await repoAccess(this.deps, token, repo);
    requireWritable(repo, access);
    try {
      await installationOf(this.deps, this.config, installation, repo);
    } catch (error) {
      if (error instanceof WorkerError && error.code === "APP_NOT_INSTALLED") {
        const message = `This installation does not cover ${repo}`;
        throw new WorkerError(409, "REPO_NOT_IN_INSTALLATION", message);
      }
      throw error;
    }
    return access!.id;
  }

  /** `POST /repos/{owner}/{repo}/init/{plan,apply,readback}` (see `init.ts`). */
  async init(
    installation: number,
    request: Request,
    owner: string,
    name: string,
    step: InitStep,
  ): Promise<Response> {
    const { storage, config, deps } = this;
    const readLimits = (repo: string) => this.readLimitsLater({ repo }, false);
    const context = { storage, config, deps, readLimits, installation, request };
    try {
      return await initAnswer(context, repoName(owner, name), step);
    } finally {
      // An apply registers, also one that fails afterwards.
      if (step === "apply") {
        await this.dispatch.tellWaiting();
      }
    }
  }

  /**
   * `DELETE /repos/{owner}/{repo}`: removes the user's own registration. Once nobody's
   * is left, new wakes stop and what was read of the repository's offline limit is
   * removed; queued jobs stay.
   */
  async unregister(
    installation: number,
    request: Request,
    owner: string,
    name: string,
  ): Promise<Response> {
    const repo = repoName(owner, name);
    const { user } = await this.identify(installation, request);
    if (!(await unregister(this.storage, repo, user.id))) {
      await forgetLimit(this.storage, repo);
    }
    await this.dispatch.tellWaiting();
    log("REPO_UNREGISTERED", { repo });
    return json(200, { state: "unregistered", repo });
  }

  /** `GET /repos`: the user's own registrations (R5.50). */
  async repos(installation: number, request: Request): Promise<Response> {
    const { user } = await this.identify(installation, request);
    const repos = (await reposOf(this.storage, user.id)).map(({ repo, by, at }) => ({
      repo,
      by,
      at,
    }));
    if (request.method === "GET") {
      return json(200, { repos });
    }
    const context = this.proposalContext(installation, request);
    return json(200, { repos, proposals: await ruleRoute(context, request) });
  }

  /**
   * `GET /mine`, which only the Worker's entry sends, with the user it identified: the
   * repositories and host names that user has in this installation; for its `admin`,
   * every registered repository instead of the user's own.
   */
  async mine(userId: number, admin = false): Promise<Response> {
    const repos = admin
      ? await allRepos(this.storage)
      : (await reposOf(this.storage, userId)).map(({ repo }) => repo);
    const hosts = (await listHosts(this.storage, userId)).map(({ name }) => name);
    return json(200, { repos, hosts });
  }
}
