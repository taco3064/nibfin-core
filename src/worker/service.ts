// The Nibfin Worker's state and operations inside its single Durable Object, which
// serializes every change to the queue. It stores jobs, hosts, registrations and
// records and answers the requests and host messages. The hosts' sockets
// (`host-sockets.ts`), pushing and taking back jobs (`dispatch.ts`), the `/live` and
// `/status` answers (`answers.ts`), the checks of a job's request (`job-body.ts`) and
// of the caller (`identify.ts`), the job a host asks about and the token it may get
// (`job-token.ts`), the App's bot account (`bot.ts`) and the owner's App maintenance
// requests (`app-maintenance.ts`) have their own modules.
import type { DurableObjectState, HostSocket } from "cloudflare:workers";
import { aliveMessage } from "./alive.ts";
import { keptRecords, liveAnswer, type Sources, statusAnswer } from "./answers.ts";
import { appStatus, appSync } from "./app-maintenance.ts";
import { keptBot } from "./bot.ts";
import type { Config } from "./config.ts";
import { Dispatch } from "./dispatch.ts";
import { decideDelivery, defaultBranchPush } from "./events.ts";
import type { GitHubDeps } from "./github.ts";
import {
  type Attachment,
  attachmentOf,
  closeQuietly,
  slotsOf,
  verificationOf,
  verifyOnlyOf,
} from "./host-messages.ts";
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
import { identify } from "./identify.ts";
import { jobResult, wakeOfBody } from "./job-body.ts";
import { jobToken, ownJob, tokenJob } from "./job-token.ts";
import { hostKey, jobKey, stopKey, stopPrefix } from "./keys.ts";
import { forgetLimit, markPushed, type Round, runRound } from "./offline-limit.ts";
import { isLight, type Job, recordOf, requeued, type Wake } from "./queue.ts";
import { isRegistered, listRepos, register, repoName, unregister } from "./registry.ts";
import type { SocketPlatform } from "./socket.ts";
import { forgetTitles, keepTitle } from "./titles.ts";
import { removeDone, stopVerification } from "./verify-stop.ts";

export class Service {
  private readonly ctx: DurableObjectState;
  private readonly config: Config;
  private readonly deps: GitHubDeps;
  private readonly sockets: SocketPlatform;
  /** The nibfin-core commit the Worker bundle was built from, null when unknown. */
  private readonly build: string | null;
  private readonly hostSockets: HostSockets;
  private readonly dispatch: Dispatch;

  constructor(
    ctx: DurableObjectState,
    config: Config,
    deps: GitHubDeps,
    sockets: SocketPlatform,
    build: string | null,
  ) {
    this.ctx = ctx;
    this.config = config;
    this.deps = deps;
    this.sockets = sockets;
    this.build = build;
    const now = () => deps.now();
    this.hostSockets = new HostSockets(ctx, now);
    this.dispatch = new Dispatch(ctx.storage, now, this.hostSockets);
  }

  private get storage() {
    return this.ctx.storage;
  }

  /** The user of the request's gh token, who may do this (see `identify.ts`). */
  private identify(request: Request, admin = false) {
    return identify(this.config, this.deps, request, admin);
  }

  /** The host of the request's host key. */
  async host(request: Request): Promise<HostRecord> {
    return hostOfKey(this.storage, bearer(request));
  }

  /** Whether this Worker serves `userId` as an Issue's first Assignee. */
  private async isAccepted(userId: number): Promise<boolean> {
    if (!this.config.organization) {
      return userId === this.config.ownerId;
    }
    // A host registered with a code belongs to its operator, so it counts for no user.
    return (await listHosts(this.storage)).some(
      (host) => host.userId === userId && host.code !== true,
    );
  }

  /** Starts what the queue allows on the connected hosts. */
  pump(): Promise<void> {
    return this.dispatch.pump();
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
  async webhook(request: Request): Promise<Response> {
    const eventName = request.headers.get("x-github-event") ?? "";
    const text = await request.text();
    let payload: unknown;
    let parsed = true;
    try {
      payload = JSON.parse(text);
    } catch {
      parsed = false;
    }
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

  /** What a delivery with a JSON payload does after the take-back. */
  private async wake(eventName: string, payload: unknown): Promise<Response> {
    // Before the decision, so that deliveries which wake nothing count too.
    await keepTitle(this.storage, this.config.liveDetails, eventName, payload);
    const decision = await decideDelivery(eventName, payload, {
      isRegistered: (repo) => isRegistered(this.storage, repo),
      isAccepted: (userId) => this.isAccepted(userId),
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
   * repository's verification job. The repository must be
   * registered; an agent job needs a first Assignee this Worker serves, and a job
   * with any other known first Assignee is ignored (R4.20, R4.22).
   */
  async addJob(request: Request): Promise<Response> {
    const body = await readBody(request);
    await this.dispatch.takeBack();
    try {
      return await this.wakeIssue(body);
    } finally {
      this.readLimitsLater({});
    }
  }

  private async wakeIssue(body: Record<string, unknown>): Promise<Response> {
    const wake = wakeOfBody(body);
    const { repo, stage, assignee } = wake;
    if (!(await isRegistered(this.storage, repo))) {
      throw new WorkerError(404, "REPO_NOT_REGISTERED", `${repo} is not registered`);
    }
    const knownUser = typeof assignee === "number";
    const served = knownUser && (await this.isAccepted(assignee));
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
    const record = recordOf(job, host.name, result, now);
    await removeDone(this.storage, job, record, now);
    await keptRecords(this.storage, now);
    log("JOB_DONE", { id, stage: job.stage, result });
    await this.pump();
    return json(200, { state: "done" });
  }

  /**
   * `POST /jobs/{id}/token`: an installation token for a job that runs on this host,
   * covering the job's repository and the repositories registered on this Worker that
   * the same App installation covers, and no other repository (R4.33), with the App's
   * bot account (R4.60). A host registered with a code gets one only for a
   * verification stage, narrowed to what that does (see `stageToken`). The token is
   * neither stored nor logged.
   */
  async token(host: HostRecord, id: string): Promise<Response> {
    // With the known limits only: a read would add to this request's GitHub calls.
    await this.dispatch.takeBack();
    const job = await tokenJob(this.storage, host, id);
    const { storage, config, deps } = this;
    const { token, expires_at, slug, repos, limited } =
      await jobToken({ storage, config, deps }, host, job);
    const bot = await keptBot(storage, deps, token, slug);
    log("TOKEN_MINTED", { id, repo: job.repo, repos, bot: bot.login });
    if (limited !== undefined) {
      log("TOKEN_REPOS_LIMITED", { id, repo: job.repo, ...limited });
    }
    // Another event may have taken the job back while GitHub was answering.
    await tokenJob(this.storage, host, id);
    return json(200, { token, expires_at, bot });
  }

  /** Where the `/live` and `/status` answers read from. */
  private get sources(): Sources {
    return {
      storage: this.storage,
      jobs: () => this.dispatch.jobs(),
      connected: () => this.hostSockets.connected(),
    };
  }

  /** `GET /live`, which needs no credential (see `liveAnswer`). */
  async live(): Promise<Response> {
    const { build, config } = this;
    return json(200, await liveAnswer(this.sources, build, config.liveDetails));
  }

  /**
   * `GET /status` (see `statusAnswer`). It starts and takes back no job. The reads of
   * offline limits it starts in the background show in a later answer.
   */
  async status(): Promise<Response> {
    const answer = await statusAnswer(this.sources, () => this.deps.now());
    this.readLimitsLater({}, false);
    return json(200, answer);
  }

  /**
   * `POST /hosts`: registers a host and returns its new key once. With a registration
   * `code` in the body it needs no gh token; otherwise the host is the token user's.
   */
  async checkIn(request: Request): Promise<Response> {
    const body = await readBody(request);
    if (typeof body.code === "string") {
      const name = hostName(body.name);
      return checkInByCode(this.storage, body.code, name, this.deps.now());
    }
    const user = await this.identify(request);
    const name = hostName(body.name);
    const { host, key } = await checkIn(this.storage, user, name, this.deps.now());
    this.hostSockets.closeHost(host.id, 4001, "HOST_KEY_REPLACED");
    log("HOST_CHECKED_IN", { host: name, login: user.login });
    return json(201, { host: name, key });
  }

  /** `POST /hosts/codes`, for the owner or an organization admin. */
  async createHostCode(request: Request): Promise<Response> {
    const user = await this.identify(request, true);
    return newCode(this.storage, user, this.deps.now());
  }

  /** `GET /hosts`: every registered host, for the owner or an organization admin. */
  async hosts(request: Request): Promise<Response> {
    await this.identify(request, true);
    return hostList(this.storage, await this.hostSockets.onlineIds());
  }

  /**
   * `DELETE /hosts/{user_id}/{name}`: the owner or an organization admin revokes any
   * host, with the same effects as the host revoking itself (R5.99).
   */
  async revokeHost(request: Request, userId: string, name: string): Promise<Response> {
    await this.identify(request, true);
    return this.revoke(await namedHost(this.storage, userId, name));
  }

  /**
   * `DELETE /hosts/self` and the owner's revoke: revokes the host's key at once
   * (R6.33), closes its sockets, puts its unfinished jobs back at their original place
   * in the queue and drops its stop notices.
   */
  async revoke(host: HostRecord): Promise<Response> {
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
   * A host message. `hello` declares the host's slots per provider, its verification
   * slots and, with `verifyOnly`, that it takes only verification stages; a host sends
   * it again when its slots change. Jobs offline past
   * their known limit are taken back first, while this socket does not count yet, so
   * that a late reconnect does not continue them; the host's remaining jobs are no
   * longer offline. One whose limit is not known after more than a minute offline is
   * held back until its repository is read in the background, and is then taken back
   * or sent. Then the host's other (half-open) sockets are closed, a host that can send
   * signs of life is told that this Worker takes them, it is told to stop every job
   * taken back from it (R4.62), every other job started on it and not done is sent
   * again once (R4.56), and the queue moves on. A host revoked meanwhile or any other
   * message closes the socket; the signs themselves are answered by Cloudflare and
   * never get here.
   */
  async message(socket: HostSocket, data: string | ArrayBuffer): Promise<void> {
    const attachment = attachmentOf(socket);
    const known =
      attachment !== undefined &&
      (await this.storage.get<HostRecord>(hostKey(attachment.hostId))) !== undefined;
    if (!known) {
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
      verification?: unknown;
      alive?: unknown;
      verifyOnly?: unknown;
    };
    const slots = message.type === "hello" ? slotsOf(message.slots) : undefined;
    const verification = verificationOf(message.verification);
    const verifyOnly = verifyOnlyOf(message.verifyOnly);
    if (slots === undefined || verification === undefined || verifyOnly === undefined) {
      log("HOST_MESSAGE_INVALID", { host: attachment.hostId });
      closeQuietly(socket, 1008, "HOST_MESSAGE_INVALID");
      return;
    }
    await this.dispatch.takeBack();
    const { hostId } = attachment;
    await this.dispatch.hostBack(hostId);
    const alive = message.alive === true;
    const helloAt = this.deps.now();
    const said: Attachment = { ...attachment, slots, verification, helloAt, alive };
    delete said.verifyOnly;
    if (verifyOnly) {
      said.verifyOnly = true;
    }
    socket.serializeAttachment(said);
    this.hostSockets.closeHost(hostId, 4000, "HOST_RECONNECTED", socket);
    if (alive) {
      try {
        socket.send(aliveMessage);
      } catch {
        // The host never gets the offer, so the socket goes silent and is dropped.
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

  /** `PUT /repos/{owner}/{repo}`: registers a repository (`init`, R5.87). */
  async register(request: Request, owner: string, name: string): Promise<Response> {
    const repo = repoName(owner, name);
    const user = await this.identify(request);
    await register(this.storage, repo, user.login, this.deps.now());
    log("REPO_REGISTERED", { repo });
    this.readLimitsLater({ repo }, false);
    return json(200, { state: "registered", repo });
  }

  /**
   * `DELETE /repos/{owner}/{repo}`: stops new wakes and removes the repository's kept
   * Issue titles and what was read of its offline limit; queued jobs stay.
   */
  async unregister(request: Request, owner: string, name: string): Promise<Response> {
    const repo = repoName(owner, name);
    await this.identify(request);
    await unregister(this.storage, repo);
    await forgetLimit(this.storage, repo);
    await forgetTitles(this.storage, repo);
    log("REPO_UNREGISTERED", { repo });
    return json(200, { state: "unregistered", repo });
  }

  async repos(request: Request): Promise<Response> {
    await this.identify(request);
    const repos = (await listRepos(this.storage)).map(({ repo, by, at }) => ({
      repo,
      by,
      at,
    }));
    return json(200, { repos });
  }

  /** `GET /app/status`, for the owner or an organization admin. */
  async appStatus(request: Request): Promise<Response> {
    const user = await this.identify(request, true);
    return appStatus({ config: this.config, deps: this.deps }, request, user);
  }

  /** `POST /app/sync`, for the owner or an organization admin. */
  async appSync(request: Request): Promise<Response> {
    const user = await this.identify(request, true);
    return appSync({ config: this.config, deps: this.deps }, request, user);
  }
}
