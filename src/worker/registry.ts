// Who uses Nibfin in which repository of this installation, as `gh nibfin init` records
// it (R5.35, R5.56). Only registered repositories' events are handled (R4.55), and a
// user is served only for the repositories they registered (R4.22). Each registration is
// kept under two keys, by repository and by user, which are written and deleted
// together. A repository name is matched without case, as GitHub does.
import type { DurableObjectStorage } from "cloudflare:workers";
import { log, WorkerError } from "./http.ts";
import {
  diagUserKey,
  limitKey,
  namedPrefix,
  repoKey,
  repoPrefix,
  repoRegistrants,
  userRepoKey,
  userRepoPrefix,
} from "./keys.ts";
import { type LimitRecord, registrationWrites } from "./limit-index.ts";
import type { NamedRepo } from "./named-repos.ts";
import type { Registrants } from "./queue.ts";

export interface Registration {
  /** `owner/name` as it was registered. */
  repo: string;
  userId: number;
  /** The login that registered it. */
  by: string;
  at: number;
  /**
   * GitHub's id of the repository; absent on a registration stored before it was kept
   * and not updated since.
   */
  repoId?: number;
}

const ownerPattern = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const namePattern = /^[A-Za-z0-9._-]{1,100}$/;

/** `owner/name` checked; anything else is `400 REPO_INVALID`. */
export function repoName(owner: string, name: string): string {
  if (!ownerPattern.test(owner) || !namePattern.test(name) || /^\.+$/.test(name)) {
    throw new WorkerError(400, "REPO_INVALID", "Not a repository name");
  }
  return `${owner}/${name}`;
}

/**
 * Refuses to register `repo` for a user whose `access` to it, undefined when GitHub
 * shows none, is not write access under that very name.
 */
export function requireWritable(
  repo: string,
  access: { fullName: string; writable: boolean } | undefined,
): void {
  // A renamed repository is registered under its current name only, as no webhook
  // carries the old one.
  if (access !== undefined && access.fullName.toLowerCase() !== repo.toLowerCase()) {
    const message = `${repo} is now ${access.fullName}`;
    throw new WorkerError(409, "REPO_RENAMED", message);
  }
  if (access?.writable !== true) {
    const message = `Write access to ${repo} is required`;
    throw new WorkerError(403, "REPO_WRITE_REQUIRED", message);
  }
}

export async function register(
  storage: DurableObjectStorage,
  repo: string,
  user: { id: number; login: string },
  now: number,
  repoId?: number,
): Promise<void> {
  const registration: Registration = {
    repo,
    userId: user.id,
    by: user.login,
    at: now,
    ...(repoId === undefined ? {} : { repoId }),
  };
  const read = await storage.get<LimitRecord>(limitKey(repo));
  // Issued without an `await` between them, so storage applies all or none.
  await Promise.all([
    storage.put(repoKey(repo, user.id), registration),
    storage.put(userRepoKey(user.id, repo), registration),
    ...registrationWrites(storage, repo, user.id, read),
  ]);
  log("REPO_REGISTERED", { repo });
}

/** The writes that give `registration` the id `repoId`, under both of its keys. */
function idWrite(
  storage: DurableObjectStorage,
  registration: Registration,
  repoId: number,
): Array<Promise<unknown>> {
  const { repo, userId } = registration;
  const value: Registration = { ...registration, repoId };
  return [
    storage.put(repoKey(repo, userId), value),
    storage.put(userRepoKey(userId, repo), value),
  ];
}

/**
 * Reads every user's registration of each of the `repos` and returns what writes their
 * ids into them. The caller issues it without awaiting anything but storage in between.
 */
export async function repoIdWrites(
  storage: DurableObjectStorage,
  repos: readonly NamedRepo[],
): Promise<() => Array<Promise<unknown>>> {
  const found: Array<[Registration, number]> = [];
  for (const { repo, id } of repos) {
    for (const registration of await registrationsOf(storage, repo)) {
      found.push([registration, id]);
    }
  }
  return () => found.flatMap(([registration, id]) => idWrite(storage, registration, id));
}

/**
 * Follows the id a delivery gives the repository `repo`: registrations of that name
 * with another id, or none, get it, as when another repository took the name over. No
 * registration is created.
 */
export async function correctRepoId(
  storage: DurableObjectStorage,
  repo: string,
  repoId: number,
): Promise<void> {
  const stale = (await registrationsOf(storage, repo))
    .filter((registration) => registration.repoId !== repoId);
  // Issued without an `await` between them, so storage applies all or none.
  await Promise.all(
    stale.flatMap((registration) => idWrite(storage, registration, repoId)));
}

/** The user's registration of `repo`, undefined without one. */
export async function registrationOf(
  storage: DurableObjectStorage,
  repo: string,
  userId: number,
): Promise<Registration | undefined> {
  return storage.get<Registration>(repoKey(repo, userId));
}

/** A name `repo` is registered with, read from one registration. */
export async function registeredName(
  storage: DurableObjectStorage,
  repo: string,
): Promise<string | undefined> {
  const prefix = repoRegistrants(repo);
  const [first] = (await storage.list<Registration>({ prefix, limit: 1 })).values();
  return first?.repo;
}

/** Whether any user has registered `repo`. */
export async function isRegistered(
  storage: DurableObjectStorage,
  repo: string,
): Promise<boolean> {
  return (await registeredName(storage, repo)) !== undefined;
}

/** Every user's registration of `repo`. */
export async function registrationsOf(
  storage: DurableObjectStorage,
  repo: string,
): Promise<Registration[]> {
  const prefix = repoRegistrants(repo);
  return [...(await storage.list<Registration>({ prefix })).values()];
}

/** Removes the user's registration of `repo` and says whether any other one is left. */
export async function unregister(
  storage: DurableObjectStorage,
  repo: string,
  userId: number,
): Promise<boolean> {
  // Issued without an `await` between them, so storage applies both or neither.
  await Promise.all([
    storage.delete(repoKey(repo, userId)),
    storage.delete(userRepoKey(userId, repo)),
    storage.delete(diagUserKey(userId, repo)),
  ]);
  return isRegistered(storage, repo);
}

/** The keys of every user's registration of `repo`, for the caller to delete. */
export async function registrationKeys(
  storage: DurableObjectStorage,
  repo: string,
): Promise<string[]> {
  return (await registrationsOf(storage, repo)).flatMap(({ userId }) => [
    repoKey(repo, userId),
    userRepoKey(userId, repo),
    diagUserKey(userId, repo),
  ]);
}

export async function isRegisteredBy(
  storage: DurableObjectStorage,
  repo: string,
  userId: number,
): Promise<boolean> {
  return (await storage.get<Registration>(repoKey(repo, userId))) !== undefined;
}

/**
 * Who may run the jobs of `repos`: the users who registered each, and the lists of all
 * limited stations (see `Registrants`).
 */
export async function registrantsOf(
  storage: DurableObjectStorage,
  repos: Iterable<string>,
): Promise<Registrants> {
  const users = new Map<string, Map<number, number | undefined>>();
  for (const repo of repos) {
    const key = repo.toLowerCase();
    if (!users.has(key)) {
      const rows = await registrationsOf(storage, repo);
      users.set(key, new Map(rows.map(({ userId, repoId }) => [userId, repoId])));
    }
  }
  const lists = await storage.list<NamedRepo[]>({ prefix: namedPrefix });
  return { users, named: [...lists.values()] };
}

/**
 * Every repository any user registered, each once though matched without case, in the
 * order of the repositories' names.
 */
export async function allRepos(storage: DurableObjectStorage): Promise<string[]> {
  const found = new Map<string, string>();
  const rows = await storage.list<Registration>({ prefix: repoPrefix });
  for (const { repo } of rows.values()) {
    found.set(repo.toLowerCase(), repo);
  }
  return [...found].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, repo]) => repo);
}

/** The user's registrations, in the order of the repositories' names. */
export async function reposOf(
  storage: DurableObjectStorage,
  userId: number,
): Promise<Registration[]> {
  const prefix = userRepoPrefix(userId);
  return [...(await storage.list<Registration>({ prefix })).values()];
}
