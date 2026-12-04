// The Nibfin Worker's state and operations inside its single Durable Object, which
// serializes every change to the queue. It stores jobs, hosts, registrations and
// records, and pushes jobs to connected hosts over hibernatable WebSockets. It also
// answers the owner's App maintenance requests about the App's webhook settings.
import type { DurableObjectState, HostSocket } from "cloudflare:workers";
import { aliveLimitMs, aliveMessage } from "./alive.ts";
import type { Config } from "./config.ts";
import { decideDelivery, titleChange } from "./events.ts";
import {
  type AppIdentity,
  appIdentity,
  appInstallation,
  appJwt,
  type Bot,
  botOf,
  type GitHubDeps,
  hookConfig,
  installationToken,
  isActiveAdmin,
  isActiveMember,
  updateHookConfig,
  userOf,
} from "./github.ts";
import {
  checkIn,
  type HostRecord,
  hostName,
  hostOfKey,
  hostUser,
  listHosts,
  removeHost,
} from "./hosts.ts";
import { bearer, json, log, readBody, WorkerError } from "./http.ts";
import { jobItems } from "./job-items.ts";
import {
  isLight,
  isOfflinePastLimit,
  isStage,
  isStarted,
  type Job,
  type JobRecord,
  merged,
  mergeTarget,
  plan,
  recordAge,
  recordOf,
  requeued,
  subjectKey,
  takenBack,
  type HostView,
  type Wake,
} from "./queue.ts";
import { isRegistered, listRepos, register, repoName, unregister } from "./registry.ts";
import { compareSecret } from "./signature.ts";
import type { SocketPlatform } from "./socket.ts";

/** What a socket keeps across hibernation: its host and what its `hello` said. */
interface Attachment {
  hostId: string;
  userId: number;
  /** Set by `hello`; a socket without it is not connected and gets no job. */
  slots?: Array<[string, number]>;
  /** When `hello` came. Worker code before the sign of life did not store it. */
  helloAt?: number;
  /** Whether the host said that it sends signs of life. */
  alive?: boolean;
}

/** The close code for a silent socket; a host that is alive after all dials again. */
const silentCode = 4002;

const jobKey = (id: string) => `job:${id}`;
/** The prefix of the kept Issue titles; the Issue's subject key follows it. */
const titlePrefix = "title:";
const titleKey = (repo: string, issue: number) =>
  `${titlePrefix}${subjectKey({ repo, subject: { issue } })}`;
const seqKey = "meta:seq";
/** The prefix of a host's stop notices, one for each job taken back from it. */
const stopPrefix = (hostId: string) => `stop:${hostId}:`;
const stopKey = (hostId: string, id: string) => `${stopPrefix(hostId)}${id}`;
/** The App's bot account, kept with the slug it was looked up for. */
const botKey = "meta:bot";
const recordKey = (record: JobRecord, id: string) =>
  `rec:${String(record.endedAt).padStart(15, "0")}:${id}`;

const providerPattern = /^[a-z][a-z0-9-]{0,31}$/;
const maxProviders = 16;
const maxSlots = 64;
/** Reasons and results: short codes in a safe character set. */
const codePattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

function isCode(value: unknown): value is string {
  return typeof value === "string" && codePattern.test(value);
}

function invalidJob(message: string): WorkerError {
  return new WorkerError(400, "JOB_INVALID", message);
}

function slotsOf(value: unknown): Array<[string, number]> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const entries = Object.entries(value);
  const valid = entries.every(
    ([provider, count]) =>
      providerPattern.test(provider) &&
      Number.isInteger(count) &&
      (count as number) >= 0 &&
      (count as number) <= maxSlots,
  );
  return valid && entries.length <= maxProviders
    ? (entries as Array<[string, number]>)
    : undefined;
}

function attachmentOf(socket: HostSocket): Attachment | undefined {
  const value = socket.deserializeAttachment() as Attachment | null | undefined;
  return value ?? undefined;
}

function closeQuietly(socket: HostSocket, code: number, reason: string): void {
  try {
    socket.close(code, reason);
  } catch {
    // Already closed: nothing is left to close.
  }
}

/** The message that hands a job to a host. */
function jobMessage(job: Job): string {
  return JSON.stringify({
    type: "job",
    id: job.id,
    repo: job.repo,
    ...job.subject,
    stage: job.stage,
    reason: job.reason,
    provider: job.provider,
    assignee: job.assignee,
    writers: job.writers,
    unconditional: job.unconditional,
  });
}

export class Service {
  private readonly ctx: DurableObjectState;
  private readonly config: Config;
  private readonly deps: GitHubDeps;
  private readonly sockets: SocketPlatform;
  /** The nibfin-core commit the Worker bundle was built from, null when unknown. */
  private readonly build: string | null;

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
  }

  private get storage() {
    return this.ctx.storage;
  }

  /**
   * The GitHub user of the request's gh token, who must be this Worker's owner (a user
   * Worker) or an active member (an organization Worker, R5.86). With `admin`, an
   * organization Worker takes only an active admin of the organization (R5.88).
   */
  async identify(
    request: Request,
    admin = false,
  ): Promise<{ id: number; login: string }> {
    const token = bearer(request);
    if (token === undefined) {
      throw new WorkerError(401, "GH_TOKEN_MISSING", "A gh token is required");
    }
    const user = await userOf(this.deps, token);
    if (!this.config.organization && user.id !== this.config.ownerId) {
      throw new WorkerError(403, "NOT_OWNER", `${user.login} does not own this Worker`);
    }
    if (
      this.config.organization &&
      admin &&
      !(await isActiveAdmin(this.deps, token, this.config.owner))
    ) {
      throw new WorkerError(
        403,
        "NOT_ADMIN",
        `${user.login} is not an active admin of ${this.config.owner}`,
      );
    }
    if (
      this.config.organization &&
      !admin &&
      !(await isActiveMember(this.deps, token, this.config.owner))
    ) {
      throw new WorkerError(
        403,
        "NOT_MEMBER",
        `${user.login} is not an active member of ${this.config.owner}`,
      );
    }
    return user;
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
    return (await listHosts(this.storage)).some((host) => host.userId === userId);
  }

  private async jobs(): Promise<Job[]> {
    return [...(await this.storage.list<Job>({ prefix: "job:" })).values()];
  }

  /** Merges `wake` into its queued job (R4.36) or queues it at the end. */
  private async enqueue(wake: Wake): Promise<{ state: "queued" | "merged"; id: string }> {
    const target = mergeTarget(await this.jobs(), wake);
    if (target !== undefined) {
      await this.storage.put(jobKey(target.id), merged(target, wake));
      return { state: "merged", id: target.id };
    }
    const seq = ((await this.storage.get<number>(seqKey)) ?? 0) + 1;
    await this.storage.put(seqKey, seq);
    const job: Job = { ...wake, id: crypto.randomUUID(), seq, queuedAt: this.deps.now() };
    await this.storage.put(jobKey(job.id), job);
    return { state: "queued", id: job.id };
  }

  private attached(tag?: string): Array<{ socket: HostSocket; attachment: Attachment }> {
    return this.ctx.getWebSockets(tag).flatMap((socket) => {
      const attachment = attachmentOf(socket);
      return attachment === undefined ? [] : [{ socket, attachment }];
    });
  }

  /**
   * Whether a socket that said `hello` gives no evidence that its host is alive. A host
   * that sends signs of life is silent once the last one, or its `hello`, is older than
   * the limit. A `hello` without a time was taken by earlier Worker code, so nothing
   * tells how old it is: the socket counts as silent, and a live host dials again. A
   * host of an earlier version, which sends no signs, counts until its socket closes.
   */
  private isSilent(socket: HostSocket, { helloAt, alive }: Attachment): boolean {
    if (helloAt === undefined) {
      return true;
    }
    if (alive !== true) {
      return false;
    }
    const sign = this.ctx.getWebSocketAutoResponseTimestamp(socket)?.getTime() ?? 0;
    return this.deps.now() - Math.max(helloAt, sign) > aliveLimitMs;
  }

  /**
   * When a socket that said `hello` last showed that its host is alive: the later of
   * the `hello` and the last sign, or now when the `hello` has no time.
   */
  private lastLife(socket: HostSocket, { helloAt }: Attachment): number {
    if (helloAt === undefined) {
      return this.deps.now();
    }
    const sign = this.ctx.getWebSocketAutoResponseTimestamp(socket)?.getTime() ?? 0;
    return Math.max(helloAt, sign);
  }

  /** Records `since` on the host's started jobs that have no offline time yet. */
  private async markOffline(hostId: string, since: number): Promise<void> {
    for (const job of await this.jobs()) {
      if (job.host === hostId && isStarted(job) && job.offlineSince === undefined) {
        await this.storage.put(jobKey(job.id), { ...job, offlineSince: since });
      }
    }
  }

  /**
   * Stops counting a silent socket and closes it. The slots go first, because a closed
   * socket can stay listed and a late sign must not make it count again. The close makes
   * a host that is alive after all dial again, and its `hello` moves the queue on;
   * signs of life alone would never reach the Worker's code.
   */
  private dropSilent(socket: HostSocket, { hostId, userId }: Attachment): void {
    const attachment: Attachment = { hostId, userId };
    socket.serializeAttachment(attachment);
    closeQuietly(socket, silentCode, "HOST_SILENT");
    log("HOST_SILENT", { host: hostId });
  }

  /**
   * The hosts that said `hello` on an open socket, are still registered and are not
   * silent; a silent socket found here is dropped, and a host left without a counted
   * socket is recorded as offline since that socket's last sign of life, which the drop
   * would otherwise lose. Dispatch, `/live` and `/status` all use this one check, so
   * they cannot disagree. A socket the Worker has just closed
   * (for example on revoke) can stay in `getWebSockets()` until its close handshake
   * ends, so a host whose record is gone is left out.
   */
  private async connected(): Promise<HostView[]> {
    const registered = new Set((await listHosts(this.storage)).map((host) => host.id));
    const hosts = new Map<string, HostView>();
    const lost = new Map<string, number>();
    for (const { socket, attachment } of this.attached()) {
      const { hostId: id, userId, slots } = attachment;
      if (slots === undefined || !registered.has(id)) {
        continue;
      }
      if (this.isSilent(socket, attachment)) {
        lost.set(id, Math.max(lost.get(id) ?? 0, this.lastLife(socket, attachment)));
        this.dropSilent(socket, attachment);
      } else {
        hosts.set(id, { id, userId, slots });
      }
    }
    for (const [id, since] of lost) {
      if (!hosts.has(id)) {
        await this.markOffline(id, since);
      }
    }
    return [...hosts.values()].sort((a, b) => a.id.localeCompare(b.id));
  }

  /**
   * Sends `job` on its host's sockets. A send that fails is left to the host's next
   * `hello`, which replays every job started on it (R4.56).
   */
  private send(socket: HostSocket, job: Job): void {
    try {
      socket.send(jobMessage(job));
    } catch {
      log("JOB_SEND_FAILED", { id: job.id });
    }
  }

  /**
   * Tells a host to stop the job it ran under `id`. The notice stays stored until the
   * host acks that id, so a send that fails is left to its next `hello`.
   */
  private sendStop(socket: HostSocket, id: string): void {
    try {
      socket.send(JSON.stringify({ type: "stop", id }));
    } catch {
      log("STOP_SEND_FAILED", { id });
    }
  }

  private closeHost(hostId: string, code: number, reason: string, keep?: HostSocket) {
    for (const socket of this.ctx.getWebSockets(hostId)) {
      if (socket !== keep) {
        closeQuietly(socket, code, reason);
      }
    }
  }

  /** Starts what `plan` allows: each job is marked started in storage, then sent. */
  async pump(): Promise<void> {
    const starts = plan(await this.jobs(), await this.connected());
    for (const start of starts) {
      const job: Job = { ...start.job, host: start.host, startedAt: this.deps.now() };
      if (start.provider !== undefined) {
        job.provider = start.provider;
      }
      await this.storage.put(jobKey(job.id), job);
      log("JOB_STARTED", { id: job.id, stage: job.stage });
      for (const { socket, attachment } of this.attached(start.host)) {
        if (attachment.slots !== undefined) {
          this.send(socket, job);
        }
      }
    }
  }

  /**
   * Takes back every started job whose host has been offline past the limit (R4.23):
   * it returns to its place under a new id, and a stop notice for the old id waits for
   * the old host (R4.62). There is no timer: each handled event that can change the
   * queue runs this first (R4.63). A job of an offline host that has no offline time
   * gets one now.
   */
  private async takeBack(): Promise<void> {
    // First, because it records the hosts of the silent sockets it drops.
    const online = new Set((await this.connected()).map((host) => host.id));
    const jobs = await this.jobs();
    const now = this.deps.now();
    let taken = false;
    for (const job of jobs.filter(isStarted)) {
      // A started job always names its host.
      const host = job.host!;
      if (online.has(host)) {
        continue;
      }
      if (job.offlineSince === undefined) {
        await this.storage.put(jobKey(job.id), { ...job, offlineSince: now });
      } else if (isOfflinePastLimit(job, now)) {
        const id = crypto.randomUUID();
        const returned = takenBack(job, id, hostUser(host), jobs);
        // Issued without an `await` between them, so storage applies all or none.
        const writes: Array<Promise<unknown>> = [
          this.storage.delete(jobKey(job.id)),
          this.storage.put(jobKey(id), returned.job),
          this.storage.put(stopKey(host, job.id), job.id),
        ];
        if (returned.absorbed !== undefined) {
          writes.push(this.storage.delete(jobKey(returned.absorbed.id)));
        }
        await Promise.all(writes);
        log("JOB_TAKEN_BACK", { id: job.id, as: id, stage: job.stage });
        taken = true;
      }
    }
    if (taken) {
      await this.pump();
    }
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
    const since = slots !== undefined && this.isSilent(socket, attachment)
      ? this.lastLife(socket, attachment)
      : this.deps.now();
    const uncounted: Attachment = { hostId, userId };
    socket.serializeAttachment(uncounted);
    if (!(await this.connected()).some((host) => host.id === hostId)) {
      await this.markOffline(hostId, since);
    }
  }

  /** `POST /webhook`, after the Worker checked its signature. */
  async webhook(request: Request): Promise<Response> {
    const eventName = request.headers.get("x-github-event") ?? "";
    const text = await request.text();
    await this.takeBack();
    let payload: unknown;
    try {
      payload = JSON.parse(text);
    } catch {
      throw new WorkerError(400, "WEBHOOK_PAYLOAD_INVALID", "The payload is not JSON");
    }
    // Before the decision, so that deliveries which wake nothing count too.
    await this.keepTitle(eventName, payload);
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

  /**
   * Keeps the title an `issues` delivery carries for a registered repository, for the
   * live details; a job carries no title. With the details off, a kept title is deleted
   * instead, so that turning them on again cannot show a title from before a rename.
   * A title is never logged.
   */
  private async keepTitle(eventName: string, payload: unknown): Promise<void> {
    const change = titleChange(eventName, payload);
    if (change === undefined || !(await isRegistered(this.storage, change.repo))) {
      return;
    }
    const key = titleKey(change.repo, change.issue);
    if (this.config.liveDetails && change.title !== undefined) {
      await this.storage.put(key, change.title);
    } else {
      await this.storage.delete(key);
    }
  }

  private async queue(wake: Wake): Promise<Response> {
    const result = await this.enqueue(wake);
    log(result.state === "queued" ? "JOB_QUEUED" : "JOB_MERGED", {
      repo: wake.repo,
      stage: wake.stage,
      id: result.id,
    });
    await this.pump();
    return json(202, result);
  }

  /**
   * `POST /jobs`: Core's wake of an Issue after a stage (R4.32). The repository must be
   * registered; an agent job needs a first Assignee this Worker serves, and a job
   * with any other known first Assignee is ignored (R4.20, R4.22).
   */
  async addJob(request: Request): Promise<Response> {
    const body = await readBody(request);
    await this.takeBack();
    const parts = typeof body.repo === "string" ? body.repo.split("/") : [];
    if (parts.length !== 2) {
      throw invalidJob("repo is not <owner>/<name>");
    }
    const repo = repoName(parts[0], parts[1]);
    const { issue, stage, reason, assignee } = body;
    if (typeof issue !== "number" || !Number.isSafeInteger(issue) || issue < 1) {
      throw invalidJob("issue is not a positive integer");
    }
    if (!isStage(stage)) {
      throw invalidJob("stage is not a Nibfin stage");
    }
    if (reason !== undefined && !isCode(reason)) {
      throw invalidJob("reason is not a short code");
    }
    const knownUser = typeof assignee === "number";
    if (
      assignee !== undefined &&
      assignee !== null &&
      !(knownUser && Number.isSafeInteger(assignee) && assignee > 0)
    ) {
      throw invalidJob("assignee is not a user id or null");
    }
    if (!(await isRegistered(this.storage, repo))) {
      throw new WorkerError(404, "REPO_NOT_REGISTERED", `${repo} is not registered`);
    }
    const served = knownUser && (await this.isAccepted(assignee));
    if ((knownUser || !isLight(stage)) && !served) {
      log("ASSIGNEE_NOT_SERVED", { repo, stage });
      return json(200, { state: "ignored", code: "ASSIGNEE_NOT_SERVED" });
    }
    const wake: Wake = {
      repo,
      subject: { issue },
      stage,
      writers: [],
      unconditional: true,
    };
    if (reason !== undefined) {
      wake.reason = reason;
    }
    if (assignee !== undefined) {
      wake.assignee = assignee;
    }
    return this.queue(wake);
  }

  private async ownJob(host: HostRecord, id: string): Promise<Job> {
    const job = await this.storage.get<Job>(jobKey(id));
    if (job === undefined || job.host !== host.id || !isStarted(job)) {
      throw new WorkerError(403, "JOB_NOT_YOURS", "No job of this host has that id");
    }
    return job;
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
    await this.takeBack();
    if (!isCode(result)) {
      throw invalidJob("result is not a short code");
    }
    if ((await this.storage.get<Job>(jobKey(id))) === undefined) {
      await this.storage.delete(stopKey(host.id, id));
      return json(200, { state: "done" });
    }
    const job = await this.ownJob(host, id);
    const now = this.deps.now();
    const record = recordOf(job, host.name, result, now);
    await this.storage.delete(jobKey(id));
    await this.storage.put(recordKey(record, id), record);
    await this.records(now);
    log("JOB_DONE", { id, stage: job.stage, result });
    await this.pump();
    return json(200, { state: "done" });
  }

  /**
   * `POST /jobs/{id}/token`: an installation token for a job that runs on this host,
   * covering the job's repository and the repositories registered on this Worker that
   * the same App installation covers, and no other repository (R4.33), with the App's
   * bot account (R4.60). The token is neither stored nor logged.
   */
  async token(host: HostRecord, id: string): Promise<Response> {
    await this.takeBack();
    const job = await this.ownJob(host, id);
    const registered = (await listRepos(this.storage)).map(({ repo }) => repo);
    const { token, expires_at, slug, repos, limited } = await installationToken(
      this.deps,
      this.config,
      job.repo,
      registered,
    );
    const bot = await this.bot(token, slug);
    log("TOKEN_MINTED", { id, repo: job.repo, repos, bot: bot.login });
    if (limited !== undefined) {
      log("TOKEN_REPOS_LIMITED", { id, repo: job.repo, ...limited });
    }
    // Another event may have taken the job back while GitHub was answering.
    await this.ownJob(host, id);
    return json(200, { token, expires_at, bot });
  }

  /**
   * The bot account of the App called `slug`. It is looked up once and kept in
   * storage, so later tokens and a restarted object reuse it; a different slug, as
   * after renaming the App, looks it up again.
   */
  private async bot(token: string, slug: string): Promise<Bot> {
    const kept = await this.storage.get<Bot & { slug: string }>(botKey);
    if (kept?.slug === slug) {
      return { login: kept.login, id: kept.id };
    }
    const bot = await botOf(this.deps, token, slug);
    await this.storage.put(botKey, { slug, ...bot });
    return bot;
  }

  /** The records of the last 24 hours, removing older ones (no timer does it). */
  private async records(now: number): Promise<JobRecord[]> {
    const stored = await this.storage.list<JobRecord>({ prefix: "rec:" });
    const kept: JobRecord[] = [];
    for (const [key, record] of stored) {
      if (record.endedAt < now - recordAge) {
        await this.storage.delete(key);
      } else {
        kept.push(record);
      }
    }
    return kept;
  }

  private async counts() {
    const jobs = await this.jobs();
    const online = await this.connected();
    const slots: Record<string, { total: number; busy: number }> = {};
    for (const host of online) {
      for (const [provider, count] of host.slots) {
        slots[provider] ??= { total: 0, busy: 0 };
        slots[provider].total += count;
      }
    }
    // The jobs that take a slot on a connected host: `busy` counts them and the live
    // details list them, so the two cannot disagree.
    const busy = jobs.filter(
      (job): job is Job & { provider: string } =>
        job.provider !== undefined && online.some((host) => host.id === job.host),
    );
    for (const job of busy) {
      slots[job.provider] ??= { total: 0, busy: 0 };
      slots[job.provider].busy += 1;
    }
    const running = jobs.filter(isStarted).length;
    return { online, slots, queued: jobs.length - running, running, jobs, busy };
  }

  /**
   * What each busy slot works on, in arrival order. Each entry is built field by field,
   * so nothing else a job holds, such as its id or host, can reach the public answer.
   * The title is the kept one, if any; GitHub is never asked.
   */
  private async details(busy: ReadonlyArray<Job & { provider: string }>) {
    return Promise.all(
      [...busy]
        .sort((a, b) => a.seq - b.seq)
        .map(async ({ provider, repo, subject, stage }) => {
          // Only Core's wake of an Issue (`POST /jobs`) queues a job that takes a slot.
          const { issue } = subject as { issue: number };
          const title = await this.storage.get<string>(titleKey(repo, issue));
          const named = title === undefined ? {} : { title };
          return { provider, repo, issue, ...named, stage };
        }),
    );
  }

  /**
   * `GET /live`, which needs no credential: the bundle's build commit and counts. Only
   * when the owner opted in, `jobs` also names the repository, Issue and stage of each
   * busy slot. A host or Runner name, host id or job id is never answered.
   */
  async live(): Promise<Response> {
    const hosts = await listHosts(this.storage);
    const { online, slots, queued, running, busy } = await this.counts();
    return json(200, {
      build: this.build,
      hosts: { online: online.length, total: hosts.length },
      slots,
      queued,
      running,
      ...(this.config.liveDetails ? { jobs: await this.details(busy) } : {}),
    });
  }

  /**
   * `GET /status`: hosts with slots and busy counts, the queue's counts, each of its
   * jobs with its host and waiting reason, and 24 h of records. It starts and takes back
   * nothing.
   */
  async status(): Promise<Response> {
    const { online, slots, queued, running, jobs } = await this.counts();
    const hosts = (await listHosts(this.storage)).map((host) => {
      const view = online.find((item) => item.id === host.id);
      return {
        name: host.name,
        login: host.login,
        online: view !== undefined,
        slots: Object.fromEntries(view?.slots ?? []),
        busy: jobs.filter((job) => job.host === host.id).length,
      };
    });
    const records = await this.records(this.deps.now());
    const items = jobItems(jobs, online);
    return json(200, { hosts, slots, queued, running, jobs: items, records });
  }

  /** `POST /hosts`: registers a host of the token's user and returns its new key once. */
  async checkIn(request: Request): Promise<Response> {
    const user = await this.identify(request);
    const name = hostName((await readBody(request)).name);
    const { host, key } = await checkIn(this.storage, user, name, this.deps.now());
    this.closeHost(host.id, 4001, "HOST_KEY_REPLACED");
    log("HOST_CHECKED_IN", { host: name, login: user.login });
    return json(201, { host: name, key });
  }

  /**
   * `DELETE /hosts/self`: revokes the host's key at once (R6.33), closes its sockets,
   * puts its unfinished jobs back at their original place in the queue and drops its
   * stop notices.
   */
  async revoke(host: HostRecord): Promise<Response> {
    await removeHost(this.storage, host);
    this.closeHost(host.id, 4001, "HOST_KEY_INVALID");
    for (const job of await this.jobs()) {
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
   * A host message. `hello` declares the host's slots per provider. Jobs offline past
   * the limit are taken back first, while this socket does not count yet, so that a
   * late reconnect does not continue them; the host's remaining jobs are no longer
   * offline. Then the host's other (half-open) sockets are closed, a host that can send
   * signs of life is told that this Worker takes them, it is told to stop every job
   * taken back from it (R4.62), every job started on it and not done is sent again once
   * (R4.56), and the queue moves on. A host revoked meanwhile or any other message
   * closes the socket; the signs themselves are answered by Cloudflare and never get
   * here.
   */
  async message(socket: HostSocket, data: string | ArrayBuffer): Promise<void> {
    const attachment = attachmentOf(socket);
    const known =
      attachment !== undefined &&
      (await this.storage.get<HostRecord>(`host:${attachment.hostId}`)) !== undefined;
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
      alive?: unknown;
    };
    const slots = message.type === "hello" ? slotsOf(message.slots) : undefined;
    if (slots === undefined) {
      log("HOST_MESSAGE_INVALID", { host: attachment.hostId });
      closeQuietly(socket, 1008, "HOST_MESSAGE_INVALID");
      return;
    }
    await this.takeBack();
    for (const job of await this.jobs()) {
      if (job.host === attachment.hostId && job.offlineSince !== undefined) {
        const online = { ...job };
        delete online.offlineSince;
        await this.storage.put(jobKey(job.id), online);
      }
    }
    const alive = message.alive === true;
    const said: Attachment = { ...attachment, slots, helloAt: this.deps.now(), alive };
    socket.serializeAttachment(said);
    this.closeHost(attachment.hostId, 4000, "HOST_RECONNECTED", socket);
    if (alive) {
      try {
        socket.send(aliveMessage);
      } catch {
        // The host never gets the offer, so the socket goes silent and is dropped.
      }
    }
    // Stops go before jobs, so a host ends an old run before it gets its successor.
    const prefix = stopPrefix(attachment.hostId);
    for (const id of (await this.storage.list<string>({ prefix })).values()) {
      this.sendStop(socket, id);
    }
    for (const job of await this.jobs()) {
      if (job.host === attachment.hostId) {
        this.send(socket, job);
      }
    }
    await this.pump();
  }

  /** `PUT /repos/{owner}/{repo}`: registers a repository (`init`, R5.87). */
  async register(request: Request, owner: string, name: string): Promise<Response> {
    const repo = repoName(owner, name);
    const user = await this.identify(request);
    await register(this.storage, repo, user.login, this.deps.now());
    log("REPO_REGISTERED", { repo });
    return json(200, { state: "registered", repo });
  }

  /**
   * `DELETE /repos/{owner}/{repo}`: stops new wakes and removes the repository's kept
   * Issue titles; queued jobs stay.
   */
  async unregister(request: Request, owner: string, name: string): Promise<Response> {
    const repo = repoName(owner, name);
    await this.identify(request);
    await unregister(this.storage, repo);
    const prefix = `${titlePrefix}${repo.toLowerCase()}#`;
    for (const key of (await this.storage.list<string>({ prefix })).keys()) {
      await this.storage.delete(key);
    }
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

  /**
   * The App JWT, or the key's state when there is none: `missing` without the key
   * secret, `invalid` when it is not a usable key.
   */
  private async jwtOrState(): Promise<string | { key: "missing" | "invalid" }> {
    if (this.config.privateKey === "") {
      return { key: "missing" };
    }
    try {
      return await appJwt(this.config, this.deps.now());
    } catch (error) {
      if (error instanceof WorkerError && error.code === "APP_KEY_INVALID") {
        return { key: "invalid" };
      }
      throw error;
    }
  }

  /** The webhook URL GitHub should send this Worker's deliveries to. */
  private static webhookUrl(request: Request): string {
    return `${new URL(request.url).origin}/webhook`;
  }

  /**
   * `GET /app/status` (R5.85, R5.88): whether the Worker holds a key GitHub accepts,
   * and for a usable key the App's slug and id (from the same `GET /app` read that
   * checks the key), its webhook URL, whether it is this Worker's, how its
   * secret compares, and whether the App is installed on the Worker's account: the
   * organization for an organization Worker, otherwise the owner the caller was just
   * verified to be. Neither the key nor a secret is answered or logged.
   */
  async appStatus(request: Request): Promise<Response> {
    const user = await this.identify(request, true);
    const workerUrl = Service.webhookUrl(request);
    const jwt = await this.jwtOrState();
    let answer: Record<string, unknown>;
    if (typeof jwt !== "string") {
      answer = { key: jwt.key, worker_url: workerUrl };
    } else {
      let app: AppIdentity;
      try {
        app = await appIdentity(this.deps, jwt);
      } catch (error) {
        if (!(error instanceof WorkerError && error.code === "APP_AUTH_REJECTED")) {
          throw error;
        }
        log("APP_STATUS_READ", { login: user.login, key: "rejected" });
        return json(200, { key: "rejected", worker_url: workerUrl });
      }
      const hook = await hookConfig(this.deps, jwt);
      const account = this.config.organization
        ? { login: this.config.owner, organization: true }
        : { login: user.login, organization: false };
      const installation = await appInstallation(this.deps, jwt, account);
      answer = {
        key: "usable",
        worker_url: workerUrl,
        app: { slug: app.slug, id: app.id },
        hook: {
          url: hook.url,
          url_matches: hook.url === workerUrl,
          secret: await compareSecret(this.config.webhookSecret, hook.secret),
        },
        ...installation,
      };
    }
    log("APP_STATUS_READ", { login: user.login, key: answer.key as string });
    return json(200, answer);
  }

  /**
   * `POST /app/sync` (R5.85, R5.88): points the App's webhook at this Worker with the
   * Worker's secret, then reads it back. A read-back that differs is
   * `502 APP_HOOK_NOT_SYNCED`.
   */
  async appSync(request: Request): Promise<Response> {
    const user = await this.identify(request, true);
    const url = Service.webhookUrl(request);
    const jwt = await this.jwtOrState();
    if (typeof jwt !== "string" && jwt.key === "missing") {
      const message = "NIBFIN_APP_PRIVATE_KEY is not set";
      throw new WorkerError(500, "WORKER_CONFIG_MISSING", message);
    }
    if (typeof jwt !== "string") {
      const message = "The App private key cannot be used";
      throw new WorkerError(500, "APP_KEY_INVALID", message);
    }
    await updateHookConfig(this.deps, jwt, { url, secret: this.config.webhookSecret });
    const hook = await hookConfig(this.deps, jwt);
    const secret = await compareSecret(this.config.webhookSecret, hook.secret);
    if (hook.url !== url || secret === "mismatch") {
      log("APP_HOOK_NOT_SYNCED", { login: user.login, secret });
      const message = "The App webhook read back differs from this Worker";
      throw new WorkerError(502, "APP_HOOK_NOT_SYNCED", message);
    }
    log("APP_HOOK_SYNCED", { login: user.login, secret });
    return json(200, { state: "synced", url, secret });
  }
}
