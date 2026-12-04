// Host registrations and host keys (R6.33). A host is keyed by its user's GitHub id
// and its name (R5.75); its key is random, shown once and stored only as a SHA-256.
import type { DurableObjectStorage } from "cloudflare:workers";
import { WorkerError } from "./http.ts";

export interface HostRecord {
  /** `<user id>:<name>`. */
  id: string;
  userId: number;
  login: string;
  name: string;
  keyHash: string;
  createdAt: number;
}

const namePattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** A host name as `runner add` sends it; anything else is `400 HOST_NAME_INVALID`. */
export function hostName(value: unknown): string {
  if (typeof value !== "string" || !namePattern.test(value)) {
    throw new WorkerError(
      400,
      "HOST_NAME_INVALID",
      "A host name is 1 to 64 letters, digits, '.', '_' or '-'",
    );
  }
  return value;
}

/** The GitHub user id a host id starts with. */
export function hostUser(id: string): number {
  return Number(id.slice(0, id.indexOf(":")));
}

/** The host name a host id ends with; a name holds no `:`. */
export function nameOfHost(id: string): string {
  return id.slice(id.indexOf(":") + 1);
}

const hostKey = (id: string) => `host:${id}`;
const keyIndex = (hash: string) => `key:${hash}`;

export async function hashKey(key: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

function randomKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const text = btoa(String.fromCharCode(...bytes));
  return `nibfin_${text.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}`;
}

/**
 * Registers host `name` of `user` with a new 256-bit key and returns the key once. A
 * host already registered keeps its record (and its jobs); its previous key stops
 * working.
 */
export async function checkIn(
  storage: DurableObjectStorage,
  user: { id: number; login: string },
  name: string,
  now: number,
): Promise<{ host: HostRecord; key: string }> {
  const id = `${user.id}:${name}`;
  const previous = await storage.get<HostRecord>(hostKey(id));
  if (previous !== undefined) {
    await storage.delete(keyIndex(previous.keyHash));
  }
  const key = randomKey();
  const host: HostRecord = {
    id,
    userId: user.id,
    login: user.login,
    name,
    keyHash: await hashKey(key),
    createdAt: previous?.createdAt ?? now,
  };
  await storage.put(hostKey(id), host);
  await storage.put(keyIndex(host.keyHash), id);
  return { host, key };
}

/** The host a key belongs to; an unknown or revoked key is `401 HOST_KEY_INVALID`. */
export async function hostOfKey(
  storage: DurableObjectStorage,
  key: string | undefined,
): Promise<HostRecord> {
  const hash = key === undefined ? undefined : await hashKey(key);
  const id = hash === undefined ? undefined : await storage.get<string>(keyIndex(hash));
  const host = id === undefined ? undefined : await storage.get<HostRecord>(hostKey(id));
  if (host === undefined) {
    throw new WorkerError(401, "HOST_KEY_INVALID", "The host key is not valid");
  }
  return host;
}

/** Removes the host and its key at once. */
export async function removeHost(
  storage: DurableObjectStorage,
  host: HostRecord,
): Promise<void> {
  await storage.delete(keyIndex(host.keyHash));
  await storage.delete(hostKey(host.id));
}

export async function listHosts(storage: DurableObjectStorage): Promise<HostRecord[]> {
  return [...(await storage.list<HostRecord>({ prefix: "host:" })).values()];
}
