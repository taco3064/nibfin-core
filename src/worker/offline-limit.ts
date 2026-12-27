// The offline limit each repository sets with `offlineRequeueMinutes` in its
// `.nibfin/settings.json` (Proposal R7.14): what the Worker keeps of its last read, when
// it reads again and in which order, and the diagnostic of a setting it cannot use. Reads
// happen only in the background of an event the Worker handles; no timer, alarm or poll
// exists (R1.15, R4.63). `README.md` documents the rules.
import type { DurableObjectStorage } from "cloudflare:workers";
import { configFileName, movedConfigMessage } from "../config/file-name.ts";
import {
  defaultOfflineRequeueMinutes,
  type OfflineRequeueProblem,
  type OfflineRequeueSetting,
} from "../config/offline-requeue.ts";
import type { Config } from "./config.ts";
import { settingReader } from "./github-settings.ts";
import { type GitHubDeps, maxRetries } from "./github.ts";
import { isQuotaError, log, quotaCode, WorkerError } from "./http.ts";
import {
  diagKey,
  diagPrefix,
  diagUserPrefix,
  dueKey,
  dueRange,
  limitKey,
} from "./keys.ts";
import {
  type Diagnosis,
  diagnosisWrites,
  type LimitRecord,
  limitWrites,
  problemOf,
  spacingMs,
  staleMs,
  underWayMs,
} from "./limit-index.ts";
import { isStarted, type Job, longestOfflineMs } from "./queue.ts";
import {
  isRegistered,
  registeredName,
  registrantsOf,
  registrationsOf,
} from "./registry.ts";

const minute = 60 * 1000;

/** For how long after it began a successful read tells the limit. */
const knownMs = 10 * minute;
/** The smallest limit a repository can set: a shorter offline period is within all. */
export const smallestLimitMs = minute;

/**
 * Requests these reads may make for one event, retries included. A Workers Free request
 * may make 50 subrequests, so even with every request redirected once they stay within.
 */
export const requestBudget = 24;
/** The most requests one read makes: 4 calls with all their attempts. */
const readCost = 4 * (1 + maxRetries);

/** The most due registered repositories one round takes from the due index. */
const dueCount = 4;

/** A repository's name as its record is looked up: without case. */
const repoKey = (repo: string) => repo.toLowerCase();

/** What is kept of each of `repos`, by repository name in lower case. */
export async function readLimitsOf(
  storage: DurableObjectStorage,
  repos: Iterable<string>,
): Promise<Map<string, LimitRecord>> {
  const found = new Map<string, LimitRecord>();
  for (const key of new Set([...repos].map(repoKey))) {
    const record = await storage.get<LimitRecord>(limitKey(key));
    if (record !== undefined) {
      found.set(key, record);
    }
  }
  return found;
}

/**
 * The offline limit of `repo`'s jobs in milliseconds, or undefined when it is not
 * known: it was never read successfully, was pushed since or was read too long ago.
 * A setting that cannot be used is a known limit of the default.
 */
export function knownLimitMs(
  records: ReadonlyMap<string, LimitRecord>,
  repo: string,
  now: number,
): number | undefined {
  const { readAt, setting } = records.get(repoKey(repo)) ?? {};
  if (readAt === undefined || setting === undefined || now - readAt > knownMs) {
    return undefined;
  }
  const minutes = "minutes" in setting ? setting.minutes : defaultOfflineRequeueMinutes;
  return minutes * minute;
}

/**
 * Marks what is kept of `repo` as outdated, as after a push to its default branch: the
 * limit is no longer known, a read is due at once and one under way no longer counts.
 */
export async function markPushed(
  storage: DurableObjectStorage,
  repo: string,
): Promise<void> {
  const record = await storage.get<LimitRecord>(limitKey(repo));
  if (record === undefined) {
    return;
  }
  const outdated: LimitRecord = { ...record, pushed: true };
  delete outdated.attempt;
  delete outdated.storesOnly;
  delete outdated.readAt;
  const name = await registeredName(storage, repo);
  await Promise.all(limitWrites(storage, repo, outdated, name));
}

/** The keys of what is kept of `repo`'s limit, for the caller to delete. */
export async function limitKeys(
  storage: DurableObjectStorage,
  repo: string,
): Promise<string[]> {
  const { dueAt } = (await storage.get<LimitRecord>(limitKey(repo))) ?? {};
  const due = dueAt === undefined ? [] : [dueKey(dueAt, repo)];
  return [limitKey(repo), diagKey(repo), ...due];
}

export async function forgetLimit(
  storage: DurableObjectStorage,
  repo: string,
): Promise<void> {
  const keys = await limitKeys(storage, repo);
  // Issued without an `await` between them, so storage applies all or none.
  await Promise.all(keys.map((key) => storage.delete(key)));
}

const applies = `The default of ${defaultOfflineRequeueMinutes} minutes applies.`;

/** What to correct, for each code; the codes are part of the `GET /status` contract. */
const corrections: Record<OfflineRequeueProblem, string> = {
  OFFLINE_REQUEUE_INVALID:
    `offlineRequeueMinutes in ${configFileName} must be a whole number of ` +
    "minutes, 1 or more.",
  CONFIG_NOT_JSON: `${configFileName} is not valid JSON; correct its syntax.`,
  CONFIG_NOT_OBJECT: `The top level of ${configFileName} must be a JSON object.`,
  CONFIG_NOT_FILE: `${configFileName} must be a regular file in the repository.`,
  CONFIG_TOO_LARGE: `${configFileName} is too large; make it 1 MB or smaller.`,
  CONFIG_MOVED: movedConfigMessage,
};

/** The registered repositories with a problem, as the admin sees them. */
async function everyDiagnosis(storage: DurableObjectStorage): Promise<Diagnosis[]> {
  const rows = await storage.list<Diagnosis>({ prefix: diagPrefix });
  const found: Diagnosis[] = [];
  for (const diagnosis of rows.values()) {
    if (await isRegistered(storage, diagnosis.repo)) {
      found.push(diagnosis);
    }
  }
  return found;
}

/**
 * What is wrong with the setting of each registered repository the reader may see whose
 * last successful read found a mistake, in the order of the repositories' names. A
 * message is fixed text and holds nothing of the file.
 */
export async function limitDiagnostics(
  storage: DurableObjectStorage,
  { userId, admin }: { userId: number; admin: boolean },
) {
  const found = admin
    ? await everyDiagnosis(storage)
    : [...(await storage.list<Diagnosis>({ prefix: diagUserPrefix(userId) })).values()];
  // The order of the registrations' keys, where a `:` ends the name.
  const order = ({ repo }: Diagnosis) => `${repoKey(repo)}:`;
  return found
    .sort((a, b) => (order(a) < order(b) ? -1 : 1))
    .map(({ repo, code }) =>
      ({ repo, code, message: `${corrections[code]} ${applies}` }));
}

/** How a round settles jobs with what it has read. */
interface Settling {
  /** Judges every started job's offline time with the known limits. */
  pass: () => Promise<void>;
  /** Sends the held back jobs that are `wanted` and whose host is connected. */
  release: (wanted: (job: Job) => boolean) => Promise<void>;
}

/** What a round of reads needs of the Worker, and what the event that starts it did. */
export interface Round {
  storage: DurableObjectStorage;
  config: Config;
  deps: GitHubDeps;
  /** The ids of the connected hosts. */
  connected: () => Promise<ReadonlySet<string>>;
  jobs: () => Promise<Job[]>;
  /** Absent for a round that only stores what it reads and looks at no job. */
  settling?: Settling;
  /** The host whose `hello` starts the round. */
  hostId?: string;
  /** The repository the event pushed or registered. */
  repo?: string;
}

/** The state a round decides from, read anew before each decision. */
interface View {
  jobs: Job[];
  online: ReadonlySet<string>;
  records: Map<string, LimitRecord>;
  /** Of the repositories of the jobs and those asked for, the registered ones. */
  registered: Set<string>;
  now: number;
}

/** Reads what concerns the repositories of the jobs and the `others` asked for. */
async function look(round: Round, others: readonly string[]): Promise<View> {
  const { storage } = round;
  // First, because it records the hosts of the silent sockets it drops.
  const online = await round.connected();
  const jobs = (await round.jobs()).sort((a, b) => a.seq - b.seq);
  const queued = jobs.map((job) => job.repo);
  const records = await readLimitsOf(storage, [...queued, ...others]);
  const registrants = await registrantsOf(storage, queued);
  const registered = new Set(
    [...registrants.users].flatMap(([key, users]) => (users.size > 0 ? [key] : [])));
  for (const repo of others) {
    if (!registrants.users.has(repoKey(repo)) && await isRegistered(storage, repo)) {
      registered.add(repoKey(repo));
    }
  }
  return { jobs, online, records, registered, now: round.deps.now() };
}

/**
 * The registered repositories that are due at `now`, the longest due first. An entry
 * of a repository nobody registered any more is removed.
 */
async function dueRepos(storage: DurableObjectStorage, now: number): Promise<string[]> {
  const rows = await storage.list<string>({ ...dueRange(now), limit: dueCount });
  const found: string[] = [];
  for (const [key, repo] of rows) {
    if (await isRegistered(storage, repo)) {
      found.push(repo);
    } else {
      await storage.delete(key);
    }
  }
  return found;
}

const isHeld = (job: Job) => isStarted(job) && job.away !== undefined;
const waits = (view: View) => (job: Job) =>
  isStarted(job) && !view.online.has(job.host!);
const heldConnected = (view: View) => (job: Job) =>
  isHeld(job) && view.online.has(job.host!);
const of = (key: string) => (job: Job) => repoKey(job.repo) === key;

const isKnown = (view: View, key: string) =>
  knownLimitMs(view.records, key, view.now) !== undefined;

function isUnderWay(record: LimitRecord | undefined, now: number): boolean {
  return record?.attempt !== undefined && now - record.attemptedAt! < underWayMs;
}

/** Whether a read of the repository `key` is due. */
function isDue(view: View, key: string): boolean {
  const record = view.records.get(key) ?? {};
  if (isUnderWay(record, view.now)) {
    return false;
  }
  const unknown = !isKnown(view, key);
  if (unknown && view.jobs.filter(heldConnected(view)).some(of(key))) {
    return true;
  }
  const { pushed, attemptedAt, readAt } = record;
  if (!pushed && attemptedAt !== undefined && view.now - attemptedAt < spacingMs) {
    return false;
  }
  if (unknown && view.jobs.filter(waits(view)).some(of(key))) {
    return true;
  }
  return view.registered.has(key) &&
    (readAt === undefined || view.now - readAt > staleMs);
}

/**
 * A repository a round may read and why: for the held back jobs of the host that said
 * `hello` (`own`), for those of other connected hosts (`held`), or because it is due.
 */
interface Candidate {
  repo: string;
  kind: "own" | "held" | "due";
}

/** The held back jobs a candidate is read for. */
function heldFor(round: Round, view: View, { repo, kind }: Candidate): Job[] {
  if (kind === "due") {
    return [];
  }
  const wanted = kind === "own"
    ? (job: Job) => isHeld(job) && job.host === round.hostId
    : heldConnected(view);
  return view.jobs.filter(wanted).filter(of(repoKey(repo)));
}

/**
 * Whether the candidate must still be read. A `hello` also reads for its own held back
 * jobs when a read is under way, and replaces it, if that read began before the
 * `hello`'s round (`earlier`) or settles no job. A settling read that began during the
 * round, as of a later `hello`, settles the jobs itself and is left to do so.
 */
function isNeeded(
  round: Round,
  view: View,
  candidate: Candidate,
  earlier: ReadonlySet<string>,
): boolean {
  const key = repoKey(candidate.repo);
  if (candidate.kind === "due") {
    return isDue(view, key);
  }
  if (heldFor(round, view, candidate).length === 0 || isKnown(view, key)) {
    return false;
  }
  const record = view.records.get(key);
  return !isUnderWay(record, view.now) ||
    (candidate.kind === "own" &&
      (record!.storesOnly === true || earlier.has(record!.attempt!)));
}

/** The repositories of `jobs`, each once, in the order of the jobs. */
function reposOf(jobs: readonly Job[]): string[] {
  const repos = new Map(jobs.map((job) => [repoKey(job.repo), job.repo]));
  return [...repos.values()];
}

/** `repos` with the never attempted first, then the oldest last attempt. */
function byAttempt(view: View, repos: string[]): string[] {
  const at = (repo: string) => view.records.get(repoKey(repo))?.attemptedAt ?? -1;
  return repos.sort((a, b) => at(a) - at(b));
}

/**
 * Whether the event of a round that settles jobs, other than a `hello`, gives it a
 * reason to start: a held back job needs a read, so does a job that has waited for its
 * offline host longer than the smallest limit, or the event pushed a repository that
 * is due.
 */
function isCalledFor(view: View, pushed: string | undefined): boolean {
  const held = view.jobs.filter(heldConnected(view)).some((job) => {
    const key = repoKey(job.repo);
    return !isKnown(view, key) && isDue(view, key);
  });
  const long = view.jobs.filter(waits(view)).some((job) =>
    longestOfflineMs(job, view.now) > smallestLimitMs &&
    isDue(view, repoKey(job.repo)));
  return held || long || (pushed !== undefined && isDue(view, repoKey(pushed)));
}

/**
 * Reads the repositories of a round one at a time, in this order: for the held back
 * jobs of the `hello`'s host, then of other connected hosts, then the repository the
 * event pushed or registered, then the other due ones, in turn from the repositories of
 * waiting jobs, by the oldest attempt, and the registered ones, by how long they have
 * been due. A round that only stores takes the event's repository and the registered
 * ones, those of jobs among them. An attempt moves a repository to the end of its list
 * even when it fails, so repositories that cannot be read delay the others by a
 * bounded number of events.
 */
async function readRound(round: Round): Promise<void> {
  const { storage, deps, settling } = round;
  const pushed = round.repo === undefined ? [] : [round.repo];
  const start = await look(round, pushed);
  const called = round.hostId !== undefined || isCalledFor(start, round.repo);
  if (settling !== undefined && !called) {
    return;
  }
  const earlier = new Set(
    [...start.records.values()].flatMap(({ attempt }) => attempt ?? []),
  );
  const held = (jobs: Job[], kind: "own" | "held") =>
    reposOf(jobs).map((repo): Candidate => ({ repo, kind }));
  const first: Candidate[] = [];
  if (settling !== undefined) {
    const own = start.jobs.filter((job) => isHeld(job) && job.host === round.hostId);
    first.push(...held(own, "own"));
    first.push(...held(start.jobs.filter(heldConnected(start)), "held"));
  }
  if (round.repo !== undefined) {
    first.push({ repo: round.repo, kind: "due" });
  }
  // A round that only stores has no held back jobs to read for first, so it takes the
  // registered repositories of the jobs here, whether or not the due index names them.
  const waiting = settling === undefined
    ? reposOf(start.jobs).filter((repo) => start.registered.has(repoKey(repo)))
    : reposOf(start.jobs.filter(waits(start)));
  const lists = [
    byAttempt(start, waiting),
    await dueRepos(storage, start.now),
  ];

  let used = 0;
  const read = settingReader({
    ...deps,
    fetch: (input, init) => {
      used += 1;
      return deps.fetch(input, init);
    },
  }, round.config);
  const done = new Set<string>();

  const attempt = async (candidate: Candidate): Promise<"read" | "skipped" | "full"> => {
    const key = repoKey(candidate.repo);
    if (done.has(key)) {
      return "skipped";
    }
    // Only storage is awaited from here until the attempt is stored, so no other
    // event can come in between and claim the same read.
    const view = await look(round, [candidate.repo]);
    if (!isNeeded(round, view, candidate, earlier)) {
      return "skipped";
    }
    if (requestBudget - used < readCost) {
      return "full";
    }
    done.add(key);
    const id = crypto.randomUUID();
    const began = view.now;
    const claimed: LimitRecord = {
      ...view.records.get(key),
      attempt: id,
      attemptedAt: began,
    };
    delete claimed.pushed;
    delete claimed.storesOnly;
    if (settling === undefined) {
      claimed.storesOnly = true;
    }
    const name = await registeredName(storage, key);
    await Promise.all(limitWrites(storage, key, claimed, name));

    let setting: OfflineRequeueSetting | undefined;
    let failed = "";
    try {
      setting = await read(candidate.repo);
    } catch (error) {
      failed = error instanceof WorkerError ? error.code : "WORKER_FAILED";
    }
    const record = await storage.get<LimitRecord>(limitKey(key));
    // A push, a later attempt or the end of the registration took this read's place.
    if (record?.attempt !== id) {
      return "read";
    }
    delete record.attempt;
    delete record.storesOnly;
    const previous = problemOf(record.setting);
    if (setting === undefined) {
      log("OFFLINE_LIMIT_READ_FAILED", { repo: candidate.repo, error: failed });
    } else {
      record.setting = setting;
      record.readAt = began;
    }
    // A read without a problem, as before, writes no diagnosis.
    const diagnosed = setting !== undefined &&
      (previous !== undefined || problemOf(setting) !== undefined);
    const registrations = diagnosed ? await registrationsOf(storage, key) : [];
    const registered = await registeredName(storage, key);
    // Issued without an `await` between them, so storage applies all or none.
    await Promise.all([
      ...limitWrites(storage, key, record, registered),
      ...(diagnosed ? diagnosisWrites(storage, registrations, setting!) : []),
    ]);
    if (settling !== undefined) {
      await settling.pass();
      if (setting === undefined) {
        await settling.release(of(key));
      }
    }
    return "read";
  };

  for (const candidate of first) {
    // A held back job whose read no longer fits is treated as after a failed read.
    if (await attempt(candidate) === "full") {
      const left = new Set(heldFor(round, start, candidate).map((job) => job.id));
      await settling?.release((job) => left.has(job.id));
    }
  }
  let turn = 0;
  while (lists.some((list) => list.length > 0)) {
    const from = lists[turn].length > 0 ? turn : 1 - turn;
    const result = await attempt({ repo: lists[from].shift()!, kind: "due" });
    if (result === "full") {
      return;
    }
    if (result === "read") {
      turn = 1 - from;
    }
  }
}

/**
 * One round of reads, run in the background after the event's own work. It changes no
 * answer: whatever fails is logged, and a later event takes up what is left.
 */
export async function runRound(round: Round): Promise<void> {
  try {
    await readRound(round);
  } catch (error) {
    const other = error instanceof Error ? error.name : typeof error;
    const name = isQuotaError(error) ? quotaCode : other;
    log("OFFLINE_LIMIT_ROUND_FAILED", { error: name });
  }
}
