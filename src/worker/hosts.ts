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
  jobKey,
  jobPrefix,
  keyIndex,
  namedKey,
} from "./keys.ts";
import type { NamedRepo } from "./named-repos.ts";
import { type Job, requeued } from "./queue.ts";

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
   * a user of the installation: it gets only verification stages, unless `repos` names
   * repositories. `userId` and `login` are then those of the code's creator.
   */
  code?: true;
  /**
   * The repositories the code named, which make the host a limited station: it serves
   * those and no other. Only a new code changes them.
   */
  repos?: NamedRepo[];
}

/** A registration code that is not spent yet, stored under its hash. */
interface CodeRecord {
  userId: number;
  login: string;
  expiresAt: number;
  repos?: NamedRepo[];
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

/** The repositories a code names, and the writes that go with storing it. */
export interface NamedCode {
  repos: NamedRepo[];
  writes: () => Array<Promise<unknown>>;
}

/**
 * Stores a new registration code of `user` and returns its text once. `named` reads,
 * from storage only, what a code with a list needs; its writes and the code are stored
 * together.
 */
export async function createCode(
  storage: DurableObjectStorage,
  user: { id: number; login: string },
  now: number,
  named?: () => Promise<NamedCode>,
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
  const key = codeKey(await hashKey(code));
  const list = await named?.();
  const record: CodeRecord = {
    userId: user.id,
    login: user.login,
    expiresAt,
    ...(list === undefined ? {} : { repos: list.repos }),
  };
  // Issued without an `await` between them, so storage applies all or none.
  await Promise.all([storage.put(key, record), ...(list?.writes() ?? [])]);
  return { code, expiresAt };
}

/**
 * Spends the code with `hash` on a host called `name` and returns the code's creator,
 * with the repositories the code names.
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
): Promise<{ id: number; login: string; repos?: NamedRepo[] }> {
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
  return { id: record.userId, login: record.login, repos: record.repos };
}

/**
 * Registers host `name` of `user` with a new 256-bit key and returns the key once. A
 * host already registered keeps its record (and its jobs); its previous key stops
 * working. A limited station that is taken over this way becomes an ordinary one, and
 * its unfinished jobs return to their place in the queue: `release` is told its id, to
 * stop counting its sockets, in the same turn as the writes, and `released` says so.
 * With `code` (a registration by one-time code) a registered host is never replaced: it
 * is `409 HOST_NAME_TAKEN`, and `repos` makes the new host a limited station. A caller
 * that must await only storage passes the key it made before.
 */
export async function checkIn(
  storage: DurableObjectStorage,
  user: { id: number; login: string },
  name: string,
  now: number,
  options: {
    code?: boolean;
    repos?: NamedRepo[];
    issued?: { key: string; keyHash: string };
    release?: (id: string) => void;
  } = {},
): Promise<{ host: HostRecord; key: string; released: boolean }> {
  const id = `${user.id}:${name}`;
  // Hashed before the read, so that only storage is awaited from the read to the writes
  // and two registrations of one name cannot both leave a working key.
  const { key, keyHash } = options.issued ?? (await newHostKey());
  const previous = await storage.get<HostRecord>(hostKey(id));
  if (previous !== undefined && options.code === true) {
    throw nameTaken(name);
  }
  // A job of a limited station may belong to another user, so it must not go on under
  // the creator's own station, whose token covers more.
  const released = previous?.repos !== undefined;
  const jobs = released
    ? [...(await storage.list<Job>({ prefix: jobPrefix })).values()]
        .filter((job) => job.host === id)
    : [];
  const host: HostRecord = {
    id,
    userId: user.id,
    login: user.login,
    name,
    keyHash,
    createdAt: previous?.createdAt ?? now,
    ...(options.code === true ? { code: true as const } : {}),
    ...(options.repos === undefined ? {} : { repos: options.repos }),
  };
  // Nothing is awaited from here until every write is issued, so storage applies all or
  // none, and no message of a released socket comes in between.
  if (released) {
    options.release?.(id);
  }
  await Promise.all([
    ...(previous === undefined ? [] : [storage.delete(keyIndex(previous.keyHash))]),
    storage.put(hostKey(id), host),
    storage.put(keyIndex(keyHash), id),
    ...(options.repos === undefined ? [] : [storage.put(namedKey(id), options.repos)]),
    ...(released ? [storage.delete(namedKey(id))] : []),
    ...jobs.map((job) => storage.put(jobKey(job.id), requeued(job))),
  ]);
  return { host, key, released };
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
  // Issued without an `await` between them, so storage applies all or none.
  await Promise.all([
    storage.delete(keyIndex(host.keyHash)),
    storage.delete(hostKey(host.id)),
    ...(host.repos === undefined ? [] : [storage.delete(namedKey(host.id))]),
  ]);
}

/** Every registered host, or with `userId` only that user's. */
export async function listHosts(
  storage: DurableObjectStorage,
  userId?: number,
): Promise<HostRecord[]> {
  const prefix = userId === undefined ? hostPrefix : `${hostPrefix}${userId}:`;
  return [...(await storage.list<HostRecord>({ prefix })).values()];
}
