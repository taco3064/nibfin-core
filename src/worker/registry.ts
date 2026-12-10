// Who uses Nibfin in which repository of this installation, as `gh nibfin init` records
// it (R5.35, R5.56). Only registered repositories' events are handled (R4.55), and a
// user is served only for the repositories they registered (R4.22). Each registration is
// kept under two keys, by repository and by user, which are written and deleted
// together. A repository name is matched without case, as GitHub does.
import type { DurableObjectStorage } from "cloudflare:workers";
import { WorkerError } from "./http.ts";
import {
  repoKey,
  repoPrefix,
  repoRegistrants,
  userRepoKey,
  userRepoPrefix,
} from "./keys.ts";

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

export async function register(
  storage: DurableObjectStorage,
  repo: string,
  user: { id: number; login: string },
  now: number,
): Promise<void> {
  const registration: Registration = { repo, userId: user.id, by: user.login, at: now };
  // Issued without an `await` between them, so storage applies both or neither.
  await Promise.all([
    storage.put(repoKey(repo, user.id), registration),
    storage.put(userRepoKey(user.id, repo), registration),
  ]);
}

/** Whether any user has registered `repo`. */
export async function isRegistered(
  storage: DurableObjectStorage,
  repo: string,
): Promise<boolean> {
  const prefix = repoRegistrants(repo);
  return (await storage.list({ prefix, limit: 1 })).size > 0;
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
  ]);
  return isRegistered(storage, repo);
}

/** The keys of every user's registration of `repo`, for the caller to delete. */
export async function registrationKeys(
  storage: DurableObjectStorage,
  repo: string,
): Promise<string[]> {
  const prefix = repoRegistrants(repo);
  const rows = await storage.list<Registration>({ prefix });
  return [...rows].flatMap(([key, { userId }]) => [key, userRepoKey(userId, repo)]);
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
      const prefix = repoRegistrants(repo);
      const rows = await storage.list<Registration>({ prefix });
      found.set(key, new Set([...rows.values()].map(({ userId }) => userId)));
    }
  }
  return found;
}

/** The user's registrations, in the order of the repositories' names. */
export async function reposOf(
  storage: DurableObjectStorage,
  userId: number,
): Promise<Registration[]> {
  const prefix = userRepoPrefix(userId);
  return [...(await storage.list<Registration>({ prefix })).values()];
}

/** Every repository someone registered, each once. */
export async function registeredRepos(storage: DurableObjectStorage): Promise<string[]> {
  const rows = await storage.list<Registration>({ prefix: repoPrefix });
  const names = new Map(
    [...rows.values()].map(({ repo }) => [repo.toLowerCase(), repo]),
  );
  return [...names.values()];
}
