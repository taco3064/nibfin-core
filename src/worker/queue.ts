// The queue rules of the Nibfin Worker, as pure functions over the stored jobs: one
// job at a time per Issue, commit or repository's verification line, in arrival order
// (R4.25, R4.57); duplicate wakes merge (R4.36); light jobs never wait for agent
// slots (R5.70); a host has one job count that all its providers share (R5.79); a job
// that runs a verification stage takes a verification slot instead, of a host of a user
// who registered its repository or of a code host (R5.94, R5.96); a station whose code
// named repositories runs every job of those and no other, and their jobs but the
// verification stages go only to such stations (R5.102); a job whose host stays offline
// past the limit is taken back for another host, of the same user unless it was such a
// station (R4.23, R4.62), with the limit its repository sets (R7.14). The Durable
// Object stores and sends what they plan (`dispatch.ts`).

import type { VerifyStageName } from "../verify/line.ts";
import { holdsRepo, type NamedRepo, servesRepo } from "./named-repos.ts";
import type { Whole } from "./station-whole.ts";

/** The stages a job runs; `route`, `finish` and `verify` run no agent. */
export const stages = [
  "route",
  "scope",
  "shape",
  "deliver",
  "review",
  "finish",
  "repair",
  "verify",
] as const;

export type Stage = (typeof stages)[number];

const lightStages: ReadonlySet<Stage> = new Set(["route", "finish", "verify"]);

export function isStage(value: unknown): value is Stage {
  return (stages as readonly unknown[]).includes(value);
}

export function isLight(stage: Stage): boolean {
  return lightStages.has(stage);
}

/**
 * What a job is about: an Issue, a commit the host maps to its Issues, or the
 * repository's verification line, which runs one job at a time (R5.94).
 */
export type Subject = { issue: number } | { sha: string } | { verify: true };

/** The subject as messages and status name it: a verify job names only its repo. */
export function subjectFields(subject: Subject): { issue?: number; sha?: string } {
  return "verify" in subject ? {} : subject;
}

/** One wake to queue, from a webhook or from Core after a stage. */
export interface Wake {
  /** `owner/name` as GitHub spells it. */
  repo: string;
  subject: Subject;
  stage: Stage;
  reason?: string;
  /**
   * The first Assignee's user id when the wake knows it, `null` when it knows the
   * Issue has none, and absent when it does not know.
   */
  assignee?: number | null;
  /**
   * The Issue's title, when the delivery or the `POST /jobs` wake that queued it
   * carried one; untrusted text.
   */
  title?: string;
  /** Event senders whose write permission the route checks (R3.56). */
  writers: string[];
  /** True when one of the merged wakes needs no permission check. */
  unconditional: boolean;
  /**
   * Set on a `verify` job that runs one stage of the verification line on a host: the
   * stage and the commit it verifies, which a newer merge may stop (R3.64). Absent on
   * a pass over the line, which is never stopped.
   */
  verifyStage?: { stage: VerifyStageName; target: string; timeoutMinutes?: number };
}

export interface Job extends Wake {
  id: string;
  /** Arrival order; a merge or a requeue keeps it. */
  seq: number;
  queuedAt: number;
  /** Set while the job runs on a host (`host` is its host id). */
  host?: string;
  provider?: string;
  startedAt?: number;
  /** Since when the host of a started job is known to be offline. */
  offlineSince?: number;
  /**
   * The longest offline period of a started job that ended before it could be judged,
   * because its repository's offline limit was not known. While it is set the job is
   * held back: it is not sent to its host again until it is judged or released.
   */
  away?: number;
  /**
   * The user whose host ran a job that was taken back. A queued job without a known
   * Assignee runs only on that user's hosts. Absent when the job was taken back from a
   * limited station, which binds it to no user.
   */
  member?: number;
}

/** `repo#issue`, `repo@sha` or `repo:verify`, without case for the repository. */
export function subjectKey(job: Pick<Wake, "repo" | "subject">): string {
  const repo = job.repo.toLowerCase();
  const { subject } = job;
  if ("verify" in subject) {
    return `${repo}:verify`;
  }
  return "issue" in subject
    ? `${repo}#${subject.issue}`
    : `${repo}@${subject.sha}`;
}

export function isStarted(job: Job): boolean {
  return job.startedAt !== undefined;
}

/**
 * The queued (not started) job `wake` merges into: the same subject and stage, and
 * both passes or both running the same verification stage of the same commit. The
 * reason, Assignee and
 * writers are not part of the match.
 */
export function mergeTarget(jobs: readonly Job[], wake: Wake): Job | undefined {
  const key = subjectKey(wake);
  return jobs.find(
    (job) =>
      !isStarted(job) &&
      job.stage === wake.stage &&
      job.verifyStage?.stage === wake.verifyStage?.stage &&
      job.verifyStage?.target === wake.verifyStage?.target &&
      subjectKey(job) === key,
  );
}

/**
 * `job` with `wake` merged in: writers unioned, `unconditional` ORed, the later reason,
 * and the later Assignee when the wake knows one (a user or none, R4.24); a wake that
 * does not know the Assignee keeps the job's. The place in line (`seq`) stays.
 */
export function merged(job: Job, wake: Wake): Job {
  const next: Job = {
    ...job,
    writers: [...new Set([...job.writers, ...wake.writers])],
    unconditional: job.unconditional || wake.unconditional,
  };
  if (wake.reason !== undefined) {
    next.reason = wake.reason;
  }
  if (wake.assignee !== undefined) {
    next.assignee = wake.assignee;
  }
  if (wake.title !== undefined) {
    next.title = wake.title;
  }
  return next;
}

/**
 * The agent jobs a host runs at once, one count for all its providers (R5.79), and
 * those providers in the host's order.
 */
export interface Station {
  jobs: number;
  providers: readonly string[];
}

/**
 * A connected host that said `hello`: its user, its shared job count and its
 * verification slots.
 */
export interface HostView {
  id: string;
  userId: number;
  station: Station;
  /**
   * What the per-provider `slots` of `/status` and `/live` count for this host, for
   * readers of that older form: the numbers an old `hello` declared, else the shared
   * count under each provider. Dispatch reads only `station`.
   */
  slots: ReadonlyArray<readonly [string, number]>;
  /** Absent for a host that declares none, which runs no verification stage. */
  verification?: number;
  /**
   * Set for a host registered with a one-time code that names no repository; only
   * verification stages are started on it.
   */
  hosted?: true;
  /**
   * The list of a limited station, a host registered with a code that names
   * repositories, as its record holds it.
   */
  repos?: readonly NamedRepo[];
  /** Set for a host whose `hello` said that it takes only verification stages. */
  verifyOnly?: true;
  /**
   * The jobs the host says wait on it for a place. Only what is shown reads it
   * (`station-waits.ts`), never what starts.
   */
  waitingJobs?: readonly string[];
  /**
   * The station's job limit over all installations it serves, and whether it serves
   * more than one. Only the answers read it, never what starts.
   */
  whole?: Whole;
}

/** Whether `host` takes only verification stages, by its record or its `hello`. */
export function stagesOnly({ hosted, verifyOnly }: HostView): boolean {
  return hosted === true || verifyOnly === true;
}

/** A job the plan starts on `host`, with the provider whose slot it takes. */
export interface Start {
  job: Job;
  host: string;
  provider?: string;
}

/** Who may run a repository's jobs. */
export interface Registrants {
  /**
   * The users who registered each repository, by its name in lower case, with the id
   * each registration holds. A repository without an entry has none.
   */
  users: ReadonlyMap<string, ReadonlyMap<number, number | undefined>>;
  /** The lists of all limited stations, offline ones included. */
  named: ReadonlyArray<readonly NamedRepo[]>;
}

/**
 * The user a job that runs no verification stage belongs to: its first Assignee when
 * known, else the user whose host it was taken back from. Undefined when it has none.
 */
export function jobUser(job: Job): number | undefined {
  return typeof job.assignee === "number" ? job.assignee : job.member;
}

/**
 * Whether `job` is one of the user `owner`'s: of a repository they registered, and a
 * verification stage, their own or nobody's. `/live` shows only these, so it shows no
 * job of another user, also not one that a limited station of the owner runs.
 */
export function ownersJob(job: Job, owner: number, registrants: Registrants): boolean {
  if (registrants.users.get(job.repo.toLowerCase())?.has(owner) !== true) {
    return false;
  }
  const user = jobUser(job);
  return job.verifyStage !== undefined || user === undefined || user === owner;
}

/**
 * Whether `host` may run `job`. A limited station runs the jobs of the repositories it
 * serves and no other: verification stages and, unless its `hello` says otherwise,
 * every other job, whoever the Assignee is. A verification stage also runs on a code
 * host without a list or on a host of a user who registered the job's repository
 * (R5.96). Any other job of a repository that a limited station's list holds runs on no
 * other host, also while those stations are offline (R5.102). Nor does it run on a
 * host that takes only stages. Of the other hosts, a job whose first Assignee is known
 * runs only on that user's hosts, and a job taken back with a user only on that user's
 * hosts. Any other job runs only on a host of a user who registered its repository, so
 * that its token covers nothing of a user of other repositories only (R5.59).
 */
export function eligible(job: Job, host: HostView, registrants: Registrants): boolean {
  const users = registrants.users.get(job.repo.toLowerCase());
  const registered = users?.has(host.userId) === true;
  if (host.repos !== undefined) {
    return registered &&
      servesRepo(host.repos, { repoId: users.get(host.userId) }) &&
      (job.verifyStage !== undefined || host.verifyOnly !== true);
  }
  if (job.verifyStage !== undefined) {
    return host.hosted === true || registered;
  }
  const ids = [...(users?.values() ?? [])];
  const limited = registrants.named.some((list) => holdsRepo(list, job.repo, ids));
  if (limited || stagesOnly(host)) {
    return false;
  }
  const user = jobUser(job);
  return user === undefined ? registered : host.userId === user;
}

const slotKey = (host: string, provider: string) => `${host}\n${provider}`;

/**
 * Why a job is not progressing. The codes are part of the `GET /status` contract, so a
 * code never changes its meaning. `NEXT_EVENT` is a queued job that nothing blocks: the
 * walk answers a start for it, and it starts with the next event that moves the queue.
 */
export type Waiting =
  | "EARLIER_JOB"
  | "NO_HOST"
  | "NO_FREE_SLOT"
  | "HOST_OFFLINE"
  | "NEXT_EVENT"
  /** The installation is suspended; the walk below never answers it. */
  | "INSTALLATION_SUSPENDED"
  /**
   * The job was sent to its station, which has no free place for it yet. It comes from
   * the station's report; the walk below never answers it.
   */
  | "STATION_FULL";

/**
 * What the queue rules say about one job: a queued job either has a `start` or the
 * reason it is `waiting`; a started job has neither while its host is connected.
 */
interface Decision {
  job: Job;
  start?: Start;
  waiting?: Exclude<Waiting, "NEXT_EVENT">;
}

/**
 * One decision for every job, in arrival order, given the connected `hosts`: what
 * starts now and why anything else does not, from the same conditions. Only the oldest
 * queued job of each subject may start, and only while none of its subject runs; later
 * jobs of the same subject never pass it. Across subjects jobs pass each other: a light
 * job takes any eligible host and no slot. An agent job takes the first eligible host
 * that runs fewer agent jobs, all providers together, than its shared count (R5.79),
 * and there the provider with fewer running agent jobs, ties by the host's order
 * (R4.19). A job that runs a verification stage takes a verification slot of an
 * eligible host, hosted ones included, and never one of the shared count.
 */
export function decide(
  jobs: readonly Job[],
  hosts: readonly HostView[],
  registrants: Registrants,
): Decision[] {
  const ordered = [...jobs].sort((a, b) => a.seq - b.seq);
  /** The agent jobs each host runs, and those of each of its providers. */
  const agents = new Map<string, number>();
  const used = new Map<string, number>();
  /** The verification stages each host runs. */
  const verifying = new Map<string, number>();
  const take = (counts: Map<string, number>, key: string) =>
    counts.set(key, (counts.get(key) ?? 0) + 1);
  const takeAgent = (host: string, provider: string) => {
    take(agents, host);
    take(used, slotKey(host, provider));
  };
  const seen = new Set<string>();
  // Every started job counts first: it holds its subject and slot wherever it stands.
  for (const job of ordered.filter(isStarted)) {
    seen.add(subjectKey(job));
    if (job.provider !== undefined && job.host !== undefined) {
      takeAgent(job.host, job.provider);
    }
    if (job.verifyStage !== undefined) {
      take(verifying, job.host!);
    }
  }
  return ordered.map((job): Decision => {
    if (isStarted(job)) {
      return hosts.some((host) => host.id === job.host)
        ? { job }
        : { job, waiting: "HOST_OFFLINE" };
    }
    const subject = subjectKey(job);
    if (seen.has(subject)) {
      return { job, waiting: "EARLIER_JOB" };
    }
    seen.add(subject);
    const hostStage = job.verifyStage !== undefined;
    const candidates = hosts.filter((host) => eligible(job, host, registrants));
    if (candidates.length === 0) {
      return { job, waiting: "NO_HOST" };
    }
    if (hostStage) {
      const host = candidates.find(({ id, verification }) =>
        (verifying.get(id) ?? 0) < (verification ?? 0));
      if (host === undefined) {
        return { job, waiting: "NO_FREE_SLOT" };
      }
      take(verifying, host.id);
      return { job, start: { job, host: host.id } };
    }
    if (isLight(job.stage)) {
      return { job, start: { job, host: candidates[0].id } };
    }
    const free = candidates.find(({ id, station }) =>
      (agents.get(id) ?? 0) < station.jobs);
    if (free === undefined) {
      return { job, waiting: "NO_FREE_SLOT" };
    }
    const running = (provider: string) => used.get(slotKey(free.id, provider)) ?? 0;
    const provider = free.station.providers.reduce((best, next) =>
      running(next) < running(best) ? next : best);
    takeAgent(free.id, provider);
    return { job, start: { job, host: free.id, provider } };
  });
}

/** The jobs to start now on the connected `hosts`, in arrival order (see `decide`). */
export function plan(
  jobs: readonly Job[],
  hosts: readonly HostView[],
  registrants: Registrants,
): Start[] {
  return decide(jobs, hosts, registrants)
    .flatMap(({ start }) => (start === undefined ? [] : [start]));
}

/** A job back in the queue at its original place, as when its host is revoked. */
export function requeued(job: Job): Job {
  const queued = { ...job };
  delete queued.host;
  delete queued.provider;
  delete queued.startedAt;
  delete queued.offlineSince;
  delete queued.away;
  delete queued.member;
  return queued;
}

/**
 * The longest single time the host of `job` has been offline: the current period, or an
 * earlier one that is not yet judged. Periods are never added up.
 */
export function longestOfflineMs(job: Job, now: number): number {
  const current = job.offlineSince === undefined ? 0 : now - job.offlineSince;
  return Math.max(job.away ?? 0, current);
}

/** Whether the host of `job` has been offline longer than `limitMs`. */
export function isOfflinePastLimit(job: Job, now: number, limitMs: number): boolean {
  return longestOfflineMs(job, now) > limitMs;
}

/**
 * The started `job` taken back from its host: queued again for the user `member`, or
 * for no user when that is undefined, at its original place under the new `id`, so
 * that nothing of the old run can be mistaken for the next one. A queued job of the
 * same subject and stage among `jobs` is merged into it as a later wake (R4.36) and
 * returned as `absorbed`.
 */
export function takenBack(
  job: Job,
  id: string,
  member: number | undefined,
  jobs: readonly Job[],
): { job: Job; absorbed?: Job } {
  const returned: Job = { ...requeued(job), id };
  if (member !== undefined) {
    returned.member = member;
  }
  const absorbed = mergeTarget(jobs, returned);
  return absorbed === undefined
    ? { job: returned }
    : { job: merged(returned, absorbed), absorbed };
}

/** What `status` and the Dashboard read of a finished job (R4.58). */
export interface JobRecord {
  repo: string;
  issue?: number;
  sha?: string;
  stage: Stage;
  host: string;
  /**
   * The user whose host ran the job, who with the installation's admin may read the
   * record (R5.60). It is never answered.
   */
  user: number;
  startedAt: number;
  endedAt: number;
  result: string;
}

/** How long job records are kept. */
export const recordAge = 24 * 60 * 60 * 1000;

export function recordOf(
  job: Job,
  host: { name: string; userId: number },
  result: string,
  now: number,
): JobRecord {
  return {
    repo: job.repo,
    ...subjectFields(job.subject),
    stage: job.stage,
    host: host.name,
    user: host.userId,
    startedAt: job.startedAt ?? now,
    endedAt: now,
    result,
  };
}
