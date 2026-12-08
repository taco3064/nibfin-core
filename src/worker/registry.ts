// The repositories `gh nibfin init` registers on this Worker (R4.55, R5.87). Only
// their events are handled; the name is matched without case, as GitHub does.
import type { DurableObjectStorage } from "cloudflare:workers";
import { WorkerError } from "./http.ts";
import { repoKey, repoPrefix } from "./keys.ts";

export interface Registration {
  /** `owner/name` as it was registered. */
  repo: string;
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
  by: string,
  now: number,
): Promise<void> {
  const registration: Registration = { repo, by, at: now };
  await storage.put(repoKey(repo), registration);
}

export async function unregister(
  storage: DurableObjectStorage,
  repo: string,
): Promise<void> {
  await storage.delete(repoKey(repo));
}

export async function isRegistered(
  storage: DurableObjectStorage,
  repo: string,
): Promise<boolean> {
  return (await storage.get<Registration>(repoKey(repo))) !== undefined;
}

export async function listRepos(storage: DurableObjectStorage): Promise<Registration[]> {
  return [...(await storage.list<Registration>({ prefix: repoPrefix })).values()];
}
