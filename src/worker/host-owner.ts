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
  type NamedCode,
  newHostKey,
  spendCode,
} from "./hosts.ts";
import { json, log, WorkerError } from "./http.ts";
import { hostKey } from "./keys.ts";
import type { Config } from "./config.ts";
import type { GitHubDeps } from "./github.ts";
import type { NamedRepo } from "./named-repos.ts";
import { installedIds, requestedRepos } from "./named-request.ts";
import {
  isRegisteredBy,
  type Registration,
  repoIdWrites,
  reposOf,
} from "./registry.ts";

/**
 * Registers a hosted host under the user who created `code`, and spends the code.
 * Everything is hashed before the code is read, so that only storage is awaited from
 * that read to the host's writes. `limited` says that the code named repositories.
 */
export async function checkInByCode(
  storage: DurableObjectStorage,
  code: string,
  name: string,
  now: number,
): Promise<{ response: Response; limited: boolean }> {
  const hash = await hashKey(code);
  const issued = await newHostKey();
  const { repos, ...creator } = await spendCode(storage, hash, name, now);
  const options = { code: true, issued, repos };
  const { key } = await checkIn(storage, creator, name, now, options);
  log("HOST_CHECKED_IN", { host: name, login: creator.login, code: 1 });
  return { response: json(201, { host: name, key }), limited: repos !== undefined };
}

/** Refuses a list holding a repository the user has not registered. */
async function requireRegistered(
  storage: DurableObjectStorage,
  userId: number,
  names: readonly string[],
): Promise<void> {
  for (const repo of names) {
    if (!(await isRegisteredBy(storage, repo, userId))) {
      const message = `You have not registered ${repo}`;
      throw new WorkerError(404, "REPO_NOT_REGISTERED", message);
    }
  }
}

/**
 * A new registration code of `user`, answered once. `repos`, as the request gave it,
 * names the repositories the station of the code serves; only repositories the user
 * registered may be named, and their ids are stored in every user's registration of
 * them.
 */
export async function newCode(
  { storage, config, deps, installation }: {
    storage: DurableObjectStorage;
    config: Config;
    deps: GitHubDeps;
    installation: number;
  },
  user: { id: number; login: string },
  repos: unknown,
): Promise<Response> {
  const names = requestedRepos(repos);
  let listed: NamedRepo[] | undefined;
  let named: (() => Promise<NamedCode>) | undefined;
  if (names !== undefined) {
    await requireRegistered(storage, user.id, names);
    const found = await installedIds(deps, config, installation, names);
    listed = found;
    named = async () => {
      // Read again, as a registration may have gone while GitHub was answering.
      await requireRegistered(storage, user.id, names);
      return { repos: found, writes: await repoIdWrites(storage, found) };
    };
  }
  const { code, expiresAt } = await createCode(storage, user, deps.now(), named);
  const expires_at = new Date(expiresAt).toISOString();
  log("HOST_CODE_CREATED", { login: user.login, expires_at });
  const answered = listed === undefined ? {} : { repos: listed.map(({ repo }) => repo) };
  return json(201, { code, expires_at, ...answered });
}

/**
 * The names to show for a limited station's list: for each id the creator's registered
 * name, the newest when there are two, else the stored name.
 */
function shownNames(
  repos: readonly NamedRepo[],
  registered: readonly Registration[],
): string[] {
  return repos.map(({ id, repo }) => {
    const [newest] = registered
      .filter((item) => item.repoId === id)
      .sort((a, b) => b.at - a.at);
    return newest?.repo ?? repo;
  });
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
  const registrations = new Map<number, Registration[]>();
  const hosts = [];
  for (const host of await listHosts(storage, userId)) {
    let repos: string[] | undefined;
    if (host.repos !== undefined) {
      const registered = registrations.get(host.userId) ??
        (await reposOf(storage, host.userId));
      registrations.set(host.userId, registered);
      repos = shownNames(host.repos, registered);
    }
    hosts.push({
      user_id: host.userId,
      name: host.name,
      login: host.login,
      code: host.code === true,
      // Left out of the JSON for a station without a list.
      repos,
      online: online.has(host.id),
      created_at: new Date(host.createdAt).toISOString(),
    });
  }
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
