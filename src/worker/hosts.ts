// Host registrations, host keys (R6.33) and one-time registration codes (R5.99). A host
// is keyed by its user's GitHub id and its name (R5.75); a key or code is random, shown
// once and stored only as a SHA-256.
import type { DurableObjectStorage } from "cloudflare:workers";
import { WorkerError } from "./http.ts";
import {
  codeKey,
  codePrefix,
  hostKey,
  hostPrefix,
  jobPrefix,
  keyIndex,
} from "./keys.ts";

export interface HostRecord {
  /** `<user id>:<name>`. */
  id: string;
  userId: number;
  login: string;
  name: string;
  keyHash: string;
  createdAt: number;
  /**
   * Set when the host was registered with a one-time code, by someone who need not be
   * a user of the installation: it gets only verification stages. `userId` and `login`
   * are then those of the code's creator.
   */
  code?: true;
}

/** A registration code that is not spent yet, stored under its hash. */
interface CodeRecord {
  userId: number;
  login: string;
  expiresAt: number;
}

/** How long a registration code works. */
const codeLifetimeMs = 60 * 60 * 1000;

const namePattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** A host name as `host add` sends it; anything else is `400 HOST_NAME_INVALID`. */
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

export async function hashKey(key: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

function randomKey(prefix: string): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const text = btoa(String.fromCharCode(...bytes));
  return `${prefix}${text.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}`;
}

/** A new host key and the hash it is stored as. */
export async function newHostKey(): Promise<{ key: string; keyHash: string }> {
  const key = randomKey("nibfin_");
  return { key, keyHash: await hashKey(key) };
}

function nameTaken(name: string): WorkerError {
  return new WorkerError(409, "HOST_NAME_TAKEN", `The host name ${name} is taken`);
}

/** The most codes one new code looks at to remove the expired ones. */
const checkedCodes = 16;

/** Stores a new registration code of `user` and returns its text once. */
export async function createCode(
  storage: DurableObjectStorage,
  user: { id: number; login: string },
  now: number,
): Promise<{ code: string; expiresAt: number }> {
  // No timer removes expired codes; creating one does.
  const stored = await storage.list<CodeRecord>(
    { prefix: codePrefix, limit: checkedCodes });
  for (const [key, record] of stored) {
    if (record.expiresAt <= now) {
      await storage.delete(key);
    }
  }
  const code = randomKey("nibfinreg_");
  const expiresAt = now + codeLifetimeMs;
  const record: CodeRecord = { userId: user.id, login: user.login, expiresAt };
  await storage.put(codeKey(await hashKey(code)), record);
  return { code, expiresAt };
}

/**
 * Spends the code with `hash` on a host called `name` and returns the code's creator.
 * An unknown, spent or expired code is `401 HOST_CODE_INVALID`. A name in use is
 * `409 HOST_NAME_TAKEN` and leaves the code unspent; a name is also in use while a job
 * still points at it, as after an interrupted revoke, so that a code host never gets
 * that job. Only storage is awaited, so no other request can spend the code in between.
 */
export async function spendCode(
  storage: DurableObjectStorage,
  hash: string,
  name: string,
  now: number,
): Promise<{ id: number; login: string }> {
  const record = await storage.get<CodeRecord>(codeKey(hash));
  if (record === undefined || record.expiresAt <= now) {
    await storage.delete(codeKey(hash));
    throw new WorkerError(401, "HOST_CODE_INVALID", "The registration code is not valid");
  }
  const id = `${record.userId}:${name}`;
  const jobs = await storage.list<{ host?: string }>({ prefix: jobPrefix });
  if (
    (await storage.get<HostRecord>(hostKey(id))) !== undefined ||
    [...jobs.values()].some((job) => job.host === id)
  ) {
    throw nameTaken(name);
  }
  await storage.delete(codeKey(hash));
  return { id: record.userId, login: record.login };
}

/**
 * Registers host `name` of `user` with a new 256-bit key and returns the key once. A
 * host already registered keeps its record (and its jobs); its previous key stops
 * working. With `code` (a registration by one-time code) a registered host is never
 * replaced: it is `409 HOST_NAME_TAKEN`. A caller that must await only storage passes
 * the key it made before.
 */
export async function checkIn(
  storage: DurableObjectStorage,
  user: { id: number; login: string },
  name: string,
  now: number,
  options: { code?: boolean; issued?: { key: string; keyHash: string } } = {},
): Promise<{ host: HostRecord; key: string }> {
  const id = `${user.id}:${name}`;
  // Hashed before the read, so that only storage is awaited from the read to the writes
  // and two registrations of one name cannot both leave a working key.
  const { key, keyHash } = options.issued ?? (await newHostKey());
  const previous = await storage.get<HostRecord>(hostKey(id));
  if (previous !== undefined) {
    if (options.code === true) {
      throw nameTaken(name);
    }
    await storage.delete(keyIndex(previous.keyHash));
  }
  const host: HostRecord = {
    id,
    userId: user.id,
    login: user.login,
    name,
    keyHash,
    createdAt: previous?.createdAt ?? now,
    ...(options.code === true ? { code: true as const } : {}),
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

/** Every registered host, or with `userId` only that user's. */
export async function listHosts(
  storage: DurableObjectStorage,
  userId?: number,
): Promise<HostRecord[]> {
  const prefix = userId === undefined ? hostPrefix : `${hostPrefix}${userId}:`;
  return [...(await storage.list<HostRecord>({ prefix })).values()];
}
