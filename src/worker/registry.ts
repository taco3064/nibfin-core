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
  repoKey,
  repoPrefix,
  repoRegistrants,
  userRepoKey,
  userRepoPrefix,
} from "./keys.ts";
import { type LimitRecord, registrationWrites } from "./limit-index.ts";

export interface Registration {
  /** `owner/name` as it was registered. */
  repo: string;
  userId: number;
  /** The login that registered it. */
  by: string;
  at: number;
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
): Promise<void> {
  const registration: Registration = { repo, userId: user.id, by: user.login, at: now };
  const read = await storage.get<LimitRecord>(limitKey(repo));
  // Issued without an `await` between them, so storage applies all or none.
  await Promise.all([
    storage.put(repoKey(repo, user.id), registration),
    storage.put(userRepoKey(user.id, repo), registration),
    ...registrationWrites(storage, repo, user.id, read),
  ]);
  log("REPO_REGISTERED", { repo });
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
 * The users who registered each of `repos`, by the repository's name in lower case,
 * which is what the queue rules match.
 */
export async function registrantsOf(
  storage: DurableObjectStorage,
  repos: Iterable<string>,
): Promise<Map<string, Set<number>>> {
  const found = new Map<string, Set<number>>();
  for (const repo of repos) {
    const key = repo.toLowerCase();
    if (!found.has(key)) {
      const rows = await registrationsOf(storage, repo);
      found.set(key, new Set(rows.map(({ userId }) => userId)));
    }
  }
  return found;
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
