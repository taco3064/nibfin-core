// The Nibfin Worker's queue at work: it stores wakes as jobs, starts what `queue.ts`
// plans on the connected hosts and takes back the jobs of hosts that stay offline.
import type { DurableObjectStorage } from "cloudflare:workers";
import type { HostSockets } from "./host-sockets.ts";
import { type HostRecord, hostUser } from "./hosts.ts";
import { log } from "./http.ts";
import {
  hostKey,
  jobKey,
  jobPrefix,
  seqKey,
  stopKey,
  suspendedKey,
} from "./keys.ts";
import { knownLimitMs, readLimitsOf, smallestLimitMs } from "./offline-limit.ts";
import {
  isOfflinePastLimit,
  isStarted,
  type HostView,
  type Job,
  merged,
  mergeTarget,
  plan,
  type Registrants,
  takenBack,
  type Wake,
} from "./queue.ts";
import { registrantsOf } from "./registry.ts";
import { nothingWaits, waitingNotices } from "./waiting-notices.ts";

const queuedRepos = (jobs: readonly Job[]) =>
  jobs.filter((job) => !isStarted(job)).map((job) => job.repo);

export class Dispatch {
  private readonly storage: DurableObjectStorage;
  private readonly now: () => number;
  private readonly sockets: HostSockets;

  constructor(storage: DurableObjectStorage, now: () => number, sockets: HostSockets) {
    this.storage = storage;
    this.now = now;
    this.sockets = sockets;
  }

  async jobs(): Promise<Job[]> {
    return [...(await this.storage.list<Job>({ prefix: jobPrefix })).values()];
  }

  /** What is kept of the limits of the repositories of the started `jobs`. */
  private limitsOf(jobs: readonly Job[]) {
    return readLimitsOf(this.storage, jobs.filter(isStarted).map((job) => job.repo));
  }

  /** Merges `wake` into its queued job (R4.36) or queues it at the end. */
  async enqueue(wake: Wake): Promise<{ state: "queued" | "merged"; id: string }> {
    const target = mergeTarget(await this.jobs(), wake);
    if (target !== undefined) {
      await this.storage.put(jobKey(target.id), merged(target, wake));
      return { state: "merged", id: target.id };
    }
    const seq = ((await this.storage.get<number>(seqKey)) ?? 0) + 1;
    await this.storage.put(seqKey, seq);
    const job: Job = { ...wake, id: crypto.randomUUID(), seq, queuedAt: this.now() };
    await this.storage.put(jobKey(job.id), job);
    return { state: "queued", id: job.id };
  }

  private async suspended(): Promise<boolean> {
    return (await this.storage.get(suspendedKey)) !== undefined;
  }

  /** Tells the hosts whether jobs wait for their places (see `waiting-notices.ts`). */
  private sendNotices(
    jobs: readonly Job[],
    hosts: readonly HostView[],
    registrants: Registrants,
  ): void {
    const notices = waitingNotices(jobs, hosts, registrants);
    this.sockets.notify((hostId) => notices.get(hostId));
  }

  /**
   * Tells the hosts what waits after an event that can change that without moving the
   * queue. Nothing is read when no host takes notices.
   */
  async tellWaiting(): Promise<void> {
    if (!this.sockets.wantsNotices()) {
      return;
    }
    if (await this.suspended()) {
      this.sockets.notify(() => nothingWaits);
      return;
    }
    const jobs = await this.jobs();
    const hosts = await this.sockets.connected();
    const registrants = await registrantsOf(this.storage, queuedRepos(jobs));
    this.sendNotices(jobs, hosts, registrants);
  }

  /**
   * Starts what `plan` allows: each job is marked started in storage, then sent. Then
   * the hosts are told what still waits. Nothing starts and nothing waits for a place
   * while the installation is suspended.
   */
  async pump(): Promise<void> {
    if (await this.suspended()) {
      this.sockets.notify(() => nothingWaits);
      return;
    }
    const jobs = await this.jobs();
    const hosts = await this.sockets.connected();
    const registrants = await registrantsOf(this.storage, queuedRepos(jobs));
    const starts = plan(jobs, hosts, registrants);
    const started = new Map<string, Job>();
    for (const start of starts) {
      const job: Job = { ...start.job, host: start.host, startedAt: this.now() };
      if (start.provider !== undefined) {
        job.provider = start.provider;
      }
      await this.storage.put(jobKey(job.id), job);
      log("JOB_STARTED", { id: job.id, stage: job.stage });
      this.sockets.sendTo(start.host, job);
      started.set(job.id, job);
    }
    const now = jobs.map((job) => started.get(job.id) ?? job);
    this.sendNotices(now, hosts, registrants);
  }

  /**
   * The one place that judges offline time, with the limit each job's repository sets
   * (R4.23, R7.14). A job past a known limit is taken back, also from a host that has
   * reconnected meanwhile, which is told to stop it at once. Within a known limit, a
   * held back job is held no longer and is sent to its connected host. With an unknown
   * limit nothing changes, except that a job found offline gets its offline time. There
   * is no timer: each handled event that can change the queue runs this first, and so
   * does each read of a repository's limit (R4.63). Only storage is awaited up to the
   * last write, so no other event can settle the same job in between.
   */
  async takeBack(): Promise<void> {
    // First, because it records the hosts of the silent sockets it drops.
    const online = await this.sockets.onlineIds();
    const jobs = await this.jobs();
    const limits = await this.limitsOf(jobs);
    const now = this.now();
    let taken = false;
    let freed = false;
    for (const job of jobs.filter(isStarted)) {
      // A started job always names its host.
      const host = job.host!;
      const connected = online.has(host);
      const limit = knownLimitMs(limits, job.repo, now);
      const current: Job = { ...job };
      if (connected) {
        delete current.offlineSince;
      }
      if (limit !== undefined && isOfflinePastLimit(current, now, limit)) {
        await this.takeFrom(host, job, jobs);
        taken = true;
        continue;
      }
      const next: Job = { ...job };
      if (!connected) {
        next.offlineSince ??= now;
      }
      if (limit !== undefined) {
        delete next.away;
      }
      const released = job.away !== undefined && next.away === undefined;
      freed ||= released;
      if (released && connected) {
        // No `await` between the send and the write: at worst the job is sent again,
        // which the host ignores.
        this.sockets.sendTo(host, next);
      }
      if (released || next.offlineSince !== job.offlineSince) {
        await this.storage.put(jobKey(job.id), next);
      }
    }
    if (taken) {
      await this.pump();
    } else if (freed) {
      await this.tellWaiting();
    }
  }

  /**
   * Takes `job` back from `host`: it returns to its place under a new id, and a stop
   * notice for the old id waits for the old host and goes to it now if it is connected
   * (R4.62). `jobs` are the jobs one of which it may merge with.
   */
  private async takeFrom(host: string, job: Job, jobs: readonly Job[]): Promise<void> {
    const id = crypto.randomUUID();
    // A job of a limited station is bound to no user. Without a record the host's
    // revoke was interrupted, and a revoke binds its jobs to no user either.
    const record = await this.storage.get<HostRecord>(hostKey(host));
    const bound = record !== undefined && record.repos === undefined;
    const returned = takenBack(job, id, bound ? hostUser(host) : undefined, jobs);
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
    this.sockets.stop(host, job.id);
  }

  /**
   * Sends the held back jobs that are `wanted` to their connected hosts and holds them
   * no longer, as when their limit could not be read. A job whose host is offline stays
   * held back for a later event.
   */
  async release(wanted: (job: Job) => boolean): Promise<void> {
    const online = await this.sockets.onlineIds();
    const jobs = await this.jobs();
    const limits = await this.limitsOf(jobs);
    let sent = false;
    for (const job of jobs) {
      const held = job.away !== undefined && online.has(job.host!) && wanted(job);
      if (held && knownLimitMs(limits, job.repo, this.now()) === undefined) {
        const next = { ...job };
        delete next.away;
        this.sockets.sendTo(job.host!, next);
        await this.storage.put(jobKey(job.id), next);
        sent = true;
      }
    }
    if (sent) {
      await this.tellWaiting();
    }
  }

  /**
   * The host said `hello`: its started jobs are no longer offline. One whose limit is
   * not known after more than a minute offline is marked as away, which holds it back
   * until its repository is read.
   */
  async hostBack(hostId: string): Promise<void> {
    const jobs = await this.jobs();
    const limits = await this.limitsOf(jobs);
    const now = this.now();
    for (const job of jobs) {
      if (job.host === hostId && job.offlineSince !== undefined) {
        const online = { ...job };
        delete online.offlineSince;
        const period = now - job.offlineSince;
        const unknown = knownLimitMs(limits, job.repo, now) === undefined;
        if (unknown && period > smallestLimitMs) {
          online.away = Math.max(job.away ?? 0, period);
        }
        await this.storage.put(jobKey(job.id), online);
      }
    }
  }
}
