// The offline limit each repository sets with `offlineRequeueMinutes` in its
// `.nibfin.json` (Proposal R7.14): what the Worker keeps of its last read, when it
// reads again and in which order, and the diagnostic of a setting it cannot use.
// Reads happen only in the background of an event the Worker handles; no timer, alarm
// or poll exists (R1.15, R4.63). `README.md` documents the rules.
import type { DurableObjectStorage } from "cloudflare:workers";
import {
  defaultOfflineRequeueMinutes,
  type OfflineRequeueProblem,
  type OfflineRequeueSetting,
} from "../config/offline-requeue.ts";
import type { Config } from "./config.ts";
import { type GitHubDeps, maxRetries, settingReader } from "./github.ts";
import { log, WorkerError } from "./http.ts";
import { limitKey, limitPrefix } from "./keys.ts";
import { isStarted, type Job, longestOfflineMs } from "./queue.ts";
import { listRepos, type Registration } from "./registry.ts";

const minute = 60 * 1000;

/** For how long after it began a successful read tells the limit. */
const knownMs = 10 * minute;
/** When a registered repository is read again, to notice a push that never came. */
const staleMs = 60 * minute;
/** For how long an attempt that did not end counts as under way. */
const underWayMs = 3 * minute;
/** The least time between two attempts, except for held back jobs and pushes. */
const spacingMs = minute;
/** The smallest limit a repository can set: a shorter offline period is within all. */
export const smallestLimitMs = minute;

/**
 * Requests these reads may make for one event, retries included. A Workers Free request
 * may make 50 subrequests, so even with every request redirected once they stay within.
 */
export const requestBudget = 24;
/** The most requests one read makes: 3 calls with all their attempts. */
const readCost = 3 * (1 + maxRetries);

/** What is kept of the reads of one repository: never file content and no token. */
export interface LimitRecord {
  /** When the last attempt began, successful or not. */
  attemptedAt?: number;
  /** The id of that attempt while it has not ended. */
  attempt?: string;
  /** Set with `attempt` when its round only stores and so settles no job. */
  storesOnly?: true;
  /** When the last successful read began; absent after a push since. */
  readAt?: number;
  /** What that read found. It outlives a push until the next successful read. */
  setting?: OfflineRequeueSetting;
  /** Set by a push until the next attempt, which is due at once. */
  pushed?: true;
}

/** A repository's name as its record is looked up: without case. */
const repoKey = (repo: string) => repo.toLowerCase();

/** The kept records, by repository name in lower case. */
export async function readLimits(
  storage: DurableObjectStorage,
): Promise<Map<string, LimitRecord>> {
  const stored = await storage.list<LimitRecord>({ prefix: limitPrefix });
  return new Map(
    [...stored].map(([key, record]) => [key.slice(limitPrefix.length), record]),
  );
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
  await storage.put(limitKey(repo), outdated);
}

export async function forgetLimit(
  storage: DurableObjectStorage,
  repo: string,
): Promise<void> {
  await storage.delete(limitKey(repo));
}

const applies = `The default of ${defaultOfflineRequeueMinutes} minutes applies.`;

/** What to correct, for each code; the codes are part of the `GET /status` contract. */
const corrections: Record<OfflineRequeueProblem, string> = {
  OFFLINE_REQUEUE_INVALID:
    "offlineRequeueMinutes in .nibfin.json must be a whole number of minutes, " +
    "1 or more.",
  CONFIG_NOT_JSON: ".nibfin.json is not valid JSON; correct its syntax.",
  CONFIG_NOT_OBJECT: "The top level of .nibfin.json must be a JSON object.",
  CONFIG_NOT_FILE: ".nibfin.json must be a regular file in the repository.",
  CONFIG_TOO_LARGE: ".nibfin.json is too large; make it 1 MB or smaller.",
};

/**
 * What is wrong with the setting of each registered repository whose last successful
 * read found a mistake, in the order of the registrations. A message is fixed text and
 * holds nothing of the file.
 */
export async function limitDiagnostics(storage: DurableObjectStorage) {
  const records = await readLimits(storage);
  return (await listRepos(storage)).flatMap(({ repo }) => {
    const setting = records.get(repoKey(repo))?.setting;
    if (setting === undefined || !("problem" in setting)) {
      return [];
    }
    const code = setting.problem;
    return [{ repo, code, message: `${corrections[code]} ${applies}` }];
  });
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
  registered: Registration[];
  now: number;
}

async function look(round: Round): Promise<View> {
  // First, because it records the hosts of the silent sockets it drops.
  const online = await round.connected();
  return {
    jobs: (await round.jobs()).sort((a, b) => a.seq - b.seq),
    online,
    records: await readLimits(round.storage),
    registered: await listRepos(round.storage),
    now: round.deps.now(),
  };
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
  return view.registered.some(({ repo }) => repoKey(repo) === key) &&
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
 * waiting jobs and the registered ones, each list by the oldest attempt. A round that
 * only stores takes the event's repository and the registered ones. An attempt moves a
 * repository to the end of its list even when it fails, so repositories that cannot be
 * read delay the others by a bounded number of events.
 */
async function readRound(round: Round): Promise<void> {
  const { storage, deps, settling } = round;
  const start = await look(round);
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
  const waiting = settling === undefined ? [] : reposOf(start.jobs.filter(waits(start)));
  const lists = [
    byAttempt(start, waiting),
    byAttempt(start, start.registered.map(({ repo }) => repo)),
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
    const view = await look(round);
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
    await storage.put(limitKey(key), claimed);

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
    if (setting === undefined) {
      log("OFFLINE_LIMIT_READ_FAILED", { repo: candidate.repo, error: failed });
    } else {
      record.setting = setting;
      record.readAt = began;
    }
    await storage.put(limitKey(key), record);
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
    const name = error instanceof Error ? error.name : typeof error;
    log("OFFLINE_LIMIT_ROUND_FAILED", { error: name });
  }
}
