// What is kept of the reads of a repository's offline limit, with the two indexes that
// follow it, so that no request lists every repository (Proposal R2.15): the registered
// repositories by when they are due to be read, and the problems their settings have,
// for the admin and for each user who registered them. Each function answers the writes
// it issued; the caller issues its own with them, without an `await` between them, so
// that storage applies all or none.
import type { DurableObjectStorage } from "cloudflare:workers";
import type {
  OfflineRequeueProblem,
  OfflineRequeueSetting,
} from "../config/offline-requeue.ts";
import { diagKey, diagUserKey, dueKey, limitKey } from "./keys.ts";

const minute = 60 * 1000;

/** When a registered repository is read again, to notice a push that never came. */
export const staleMs = 60 * minute;
/** For how long an attempt that did not end counts as under way. */
export const underWayMs = 3 * minute;
/** The least time between two attempts, except for held back jobs and pushes. */
export const spacingMs = minute;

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
  /** Where the due index lists the repository; absent while it does not. */
  dueAt?: number;
}

/** What `diag:` and `diagu:` keep of a repository whose setting has a problem. */
export interface Diagnosis {
  /** The name it was registered with. */
  repo: string;
  code: OfflineRequeueProblem;
}

export function problemOf(
  setting: OfflineRequeueSetting | undefined,
): OfflineRequeueProblem | undefined {
  return setting !== undefined && "problem" in setting ? setting.problem : undefined;
}

/** From when a registered repository with this record is due to be read. */
function dueAtOf({ pushed, attempt, attemptedAt, readAt }: LimitRecord): number {
  if (pushed === true) {
    return 0;
  }
  const stale = readAt === undefined ? 0 : readAt + staleMs;
  if (attemptedAt === undefined) {
    return stale;
  }
  const wait = attempt === undefined ? spacingMs : underWayMs;
  return Math.max(stale, attemptedAt + wait);
}

/**
 * Stores `record` of `repo` and moves its due entry along. `record.dueAt` is where the
 * entry is now. `registered` is a name the repository is registered with, or undefined
 * when nobody registered it, so that it has no entry.
 */
export function limitWrites(
  storage: DurableObjectStorage,
  repo: string,
  record: LimitRecord,
  registered: string | undefined,
): Array<Promise<unknown>> {
  const { dueAt: previous, ...next }: LimitRecord = record;
  const dueAt = registered === undefined ? undefined : dueAtOf(next);
  const writes: Array<Promise<unknown>> = [
    storage.put(limitKey(repo), dueAt === undefined ? next : { ...next, dueAt }),
  ];
  if (previous !== undefined && previous !== dueAt) {
    writes.push(storage.delete(dueKey(previous, repo)));
  }
  if (dueAt !== undefined && previous !== dueAt) {
    writes.push(storage.put(dueKey(dueAt, repo), registered));
  }
  return writes;
}

/** Indexes the registration of `repo` by `userId`, given what is kept of its reads. */
export function registrationWrites(
  storage: DurableObjectStorage,
  repo: string,
  userId: number,
  record: LimitRecord = {},
): Array<Promise<unknown>> {
  const dueAt = record.dueAt ?? dueAtOf(record);
  // Put also when the record names it already, as the entry may be gone.
  const writes = [storage.put(dueKey(dueAt, repo), repo)];
  if (record.dueAt === undefined) {
    writes.push(storage.put(limitKey(repo), { ...record, dueAt }));
  }
  const code = problemOf(record.setting);
  if (code !== undefined) {
    const found: Diagnosis = { repo, code };
    writes.push(
      storage.put(diagKey(repo), found),
      storage.put(diagUserKey(userId, repo), found),
    );
  }
  return writes;
}

/**
 * Stores or removes the diagnosis of `repo` after a read found `setting`, for the admin
 * and for each of its `registrations`.
 */
export function diagnosisWrites(
  storage: DurableObjectStorage,
  registrations: ReadonlyArray<{ repo: string; userId: number }>,
  setting: OfflineRequeueSetting,
): Array<Promise<unknown>> {
  const last = registrations.at(-1);
  if (last === undefined) {
    return [];
  }
  const { repo } = last;
  const code = problemOf(setting);
  const keys = [
    diagKey(repo),
    ...registrations.map(({ userId }) => diagUserKey(userId, repo)),
  ];
  return keys.map((key) =>
    code === undefined ? storage.delete(key) : storage.put(key, { repo, code }));
}
