// Registration by a one-time code and what users do with registered hosts: an
// installation's admin creates a code (R5.99), and a user lists their own hosts and
// finds one to revoke, which for the admin may be any (R5.29). The Durable Object
// (`service.ts`) checks who asks and does the revoke itself.
import type { DurableObjectStorage } from "cloudflare:workers";
import {
  checkIn,
  createCode,
  hashKey,
  type HostRecord,
  hostName,
  listHosts,
  newHostKey,
  spendCode,
} from "./hosts.ts";
import { json, log, WorkerError } from "./http.ts";
import { hostKey } from "./keys.ts";

/**
 * Registers a hosted host under the user who created `code`, and spends the code.
 * Everything is hashed before the code is read, so that only storage is awaited from
 * that read to the host's writes.
 */
export async function checkInByCode(
  storage: DurableObjectStorage,
  code: string,
  name: string,
  now: number,
): Promise<Response> {
  const hash = await hashKey(code);
  const issued = await newHostKey();
  const creator = await spendCode(storage, hash, name, now);
  const { key } = await checkIn(storage, creator, name, now, { code: true, issued });
  log("HOST_CHECKED_IN", { host: name, login: creator.login, code: 1 });
  return json(201, { host: name, key });
}

/** A new registration code of `user`, answered once. */
export async function newCode(
  storage: DurableObjectStorage,
  user: { id: number; login: string },
  now: number,
): Promise<Response> {
  const { code, expiresAt } = await createCode(storage, user, now);
  const expires_at = new Date(expiresAt).toISOString();
  log("HOST_CODE_CREATED", { login: user.login, expires_at });
  return json(201, { code, expires_at });
}

/**
 * Every registered host, or with `userId` only that user's; `online` holds the ids of
 * the connected ones.
 */
export async function hostList(
  storage: DurableObjectStorage,
  online: ReadonlySet<string>,
  userId?: number,
): Promise<Response> {
  const hosts = (await listHosts(storage, userId)).map((host) => ({
    user_id: host.userId,
    name: host.name,
    login: host.login,
    code: host.code === true,
    online: online.has(host.id),
    created_at: new Date(host.createdAt).toISOString(),
  }));
  return json(200, { hosts });
}

/** The registered host `name` of user `userId`; none is `404 HOST_NOT_FOUND`. */
export async function namedHost(
  storage: DurableObjectStorage,
  userId: string,
  name: string,
): Promise<HostRecord> {
  const host = await storage.get<HostRecord>(hostKey(`${userId}:${hostName(name)}`));
  if (host === undefined) {
    throw new WorkerError(404, "HOST_NOT_FOUND", "No such host is registered");
  }
  return host;
}
