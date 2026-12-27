// The Worker's GitHub calls made as the App: its registration, an installation's
// account and organization memberships read with the App JWT, installation tokens
// signed with the App key for the registered repositories of one installation, and the
// App's bot account, read with such a token or with a signed-in user's. Error text never
// carries a token, the JWT, the key or a secret.
import { appJwt } from "./app-jwt.ts";
import type { Config } from "./config.ts";
import {
  type Answer,
  call,
  type Caller,
  type GitHubDeps,
  perPage,
  record,
  textOf,
  texts,
  textValues,
  unavailable,
} from "./github.ts";
import { WorkerError } from "./http.ts";

/**
 * The membership of the user `user` in `org`, the account of installation `id`, read
 * as the App with a token that may only read members. Undefined when there is none, or
 * when the login now belongs to someone else.
 */
export async function appMembershipOf(
  deps: GitHubDeps,
  config: Config,
  id: number,
  org: string,
  user: { id: number; login: string },
): Promise<{ state: unknown; role: unknown } | undefined> {
  const jwt = await appJwt(config, deps.now());
  const permissions = { members: "read" as const };
  const { token } = await mint(deps, jwt, id, { permissions });
  const path = `/orgs/${encodeURIComponent(org)}/memberships/` +
    encodeURIComponent(user.login);
  let answer: Answer;
  try {
    answer = await call(deps, { method: "GET", path, auth: token }, true);
  } catch (error) {
    throw unavailable("Reading the membership", error, "installation");
  }
  const { state, role, user: member } = record(answer.data);
  return answer.status === 404 || record(member).id !== user.id
    ? undefined
    : { state, role };
}

/** The App's own registration, read with the App JWT (`GET /app`). */
async function readApp(
  deps: GitHubDeps,
  config: Config,
): Promise<Record<string, unknown>> {
  const jwt = await appJwt(config, deps.now());
  let answer: Answer;
  try {
    answer = await call(deps, { method: "GET", path: "/app", auth: jwt });
  } catch (error) {
    throw unavailable("Reading the App", error, "app");
  }
  return record(answer.data);
}

/**
 * The account that owns the App. An enterprise has no `type`, so it is no user
 * account.
 */
export async function appOwner(
  deps: GitHubDeps,
  config: Config,
): Promise<{ id: unknown; type: unknown }> {
  const { id, type } = record((await readApp(deps, config)).owner);
  return { id, type };
}

/**
 * The permissions and events the App's registration asks for now, and the App's slug,
 * empty when GitHub names none.
 */
export async function appRegistration(
  deps: GitHubDeps,
  config: Config,
): Promise<{
  slug: string;
  permissions: Record<string, string>;
  events: string[];
}> {
  const { slug, permissions, events } = await readApp(deps, config);
  if (
    typeof permissions !== "object" ||
    permissions === null ||
    !Array.isArray(events)
  ) {
    const message = "GitHub returned no App permissions";
    throw new WorkerError(502, "GITHUB_UNAVAILABLE", message);
  }
  return {
    slug: textOf(slug),
    permissions: textValues(permissions),
    events: texts(events),
  };
}

/** The user or organization an installation is on. */
export interface Account {
  id: number;
  login: string;
  /** `User` for a personal installation. */
  type: string;
}

/** The App's slug, which names its public page (`GET /app`). */
export async function appSlug(deps: GitHubDeps, config: Config): Promise<string> {
  const { slug } = await readApp(deps, config);
  if (typeof slug !== "string") {
    throw new WorkerError(502, "GITHUB_UNAVAILABLE", "GitHub returned no App slug");
  }
  return slug;
}

/**
 * The account of installation `id` and since when it is suspended (null when it is
 * not), with what it has accepted of the App and its settings page, read with the App
 * JWT (`GET /app/installations/{id}`). An installation the App does not have is
 * `404 INSTALLATION_UNKNOWN`.
 */
export async function installationAccount(
  deps: GitHubDeps,
  config: Config,
  id: number,
): Promise<
  Account & {
    suspended_at: string | null;
    permissions: Record<string, string>;
    htmlUrl: string;
  }
> {
  const jwt = await appJwt(config, deps.now());
  const path = `/app/installations/${id}`;
  let answer: Answer;
  try {
    answer = await call(deps, { method: "GET", path, auth: jwt }, true);
  } catch (error) {
    throw unavailable("Reading the installation", error, "app");
  }
  if (answer.status === 404) {
    const message = "The App has no such installation";
    throw new WorkerError(404, "INSTALLATION_UNKNOWN", message);
  }
  const { account, suspended_at: suspended, permissions, html_url: url } =
    record(answer.data);
  const { id: accountId, login, type } = record(account);
  if (
    typeof accountId !== "number" ||
    typeof login !== "string" ||
    typeof type !== "string"
  ) {
    const message = "GitHub returned no installation account";
    throw new WorkerError(502, "GITHUB_UNAVAILABLE", message);
  }
  const since = typeof suspended === "string" ? suspended : null;
  return {
    id: accountId,
    login,
    type,
    suspended_at: since,
    permissions: textValues(permissions),
    htmlUrl: textOf(url),
  };
}

/** A short-lived installation token, when it expires and the slug of its App. */
export interface InstallationToken {
  token: string;
  expires_at: string;
  slug: string;
  /** How many repositories the token was minted for, for logging. */
  repos: number;
  /** What was left unchecked or cut off, for logging; undefined when nothing was. */
  limited?: { installed: number; checked: number; kept: number };
}

/**
 * Listing pages of an installation's repositories read for one token, 100 a page.
 * One token request makes at most 4 + `maxListPages` GitHub calls (installation
 * read, listing token, pages, final token, bot), each with `maxRetries` retries:
 * 9 × 4 = 36 subrequests, under the 50 a Workers Free request may make.
 */
export const maxListPages = 5;

/** Repositories GitHub accepts in one installation token. */
export const maxTokenRepos = 500;

/** What narrows a minted token, and how long each attempt to mint it may take. */
interface MintOptions {
  repositories?: string[];
  repositoryIds?: number[];
  permissions?: Record<string, "read" | "write">;
  timeoutMs?: number;
}

/**
 * Mints a token of installation `id` with the App JWT. `repositories` limits it to
 * those names, `repositoryIds` to the repositories with those GitHub ids and
 * `permissions` to those permissions; without them it covers the whole installation
 * with all of the App's permissions.
 */
export async function mint(
  deps: GitHubDeps,
  jwt: string,
  id: number,
  { repositories, repositoryIds, permissions, timeoutMs }: MintOptions = {},
): Promise<{ token: string; expires_at: string }> {
  const narrowed = [repositories, repositoryIds, permissions]
    .some((limit) => limit !== undefined);
  let minted: Answer;
  try {
    minted = await call(deps, {
      method: "POST",
      path: `/app/installations/${id}/access_tokens`,
      auth: jwt,
      timeoutMs,
      ...(narrowed
        ? { body: { repositories, repository_ids: repositoryIds, permissions } }
        : {}),
    });
  } catch (error) {
    throw unavailable("Minting the token", error, "app");
  }
  const { token, expires_at: expiresAt } = record(minted.data);
  if (typeof token !== "string" || typeof expiresAt !== "string") {
    throw new WorkerError(502, "GITHUB_UNAVAILABLE", "GitHub returned no token");
  }
  return { token, expires_at: expiresAt };
}

/** An entry of an installation's repository list; `id` is as GitHub answered it. */
interface ListedRepo {
  id: unknown;
  name: string;
  fullName: string;
}

/**
 * The repositories an installation covers (`GET /installation/repositories`, read
 * with a token of that installation), at most `maxListPages` pages of them, with the
 * total GitHub reports and how many entries the pages read held.
 */
export async function installedRepos(
  deps: GitHubDeps,
  token: string,
): Promise<{ total: number; seen: number; repos: ListedRepo[] }> {
  const repos: ListedRepo[] = [];
  let total = 0;
  let seen = 0;
  for (let page = 1; page <= maxListPages; page += 1) {
    let answer: Answer;
    try {
      answer = await call(deps, {
        method: "GET",
        path: `/installation/repositories?per_page=${perPage}&page=${page}`,
        auth: token,
      });
    } catch (error) {
      throw unavailable("Listing the installation's repositories", error, "installation");
    }
    const { total_count: count, repositories } = record(answer.data);
    if (typeof count !== "number" || !Array.isArray(repositories)) {
      const message = "GitHub returned no repository list";
      throw new WorkerError(502, "GITHUB_UNAVAILABLE", message);
    }
    total = count;
    seen += repositories.length;
    for (const item of repositories) {
      const { id, name, full_name: fullName } = record(item);
      if (typeof name === "string" && typeof fullName === "string") {
        repos.push({ id, name, fullName });
      }
    }
    if (repositories.length === 0 || page * perPage >= total) {
      break;
    }
  }
  return { total, seen, repos };
}

/**
 * The App's installation on `repo` as GitHub answers it, with the JWT that read it and
 * the repository's name; `status` is 404 when the App is not installed on it.
 */
export async function repoInstallation(
  deps: GitHubDeps,
  config: Config,
  repo: string,
) {
  const [owner, name] = repo.split("/");
  const jwt = await appJwt(config, deps.now());
  const path = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
  let answer: Answer;
  try {
    answer = await call(
      deps,
      { method: "GET", path: `${path}/installation`, auth: jwt },
      true,
    );
  } catch (error) {
    throw unavailable("Reading the installation", error, "app");
  }
  const { id, app_slug: slug } = record(answer.data);
  return { status: answer.status, name, jwt, id, slug };
}

/**
 * The App's installation on `repo`, with the JWT that read it and the repository's
 * name. A repository the App is not installed on, or is installed on through another
 * installation than `expected`, is `409 APP_NOT_INSTALLED`.
 */
export async function installationOf(
  deps: GitHubDeps,
  config: Config,
  expected: number,
  repo: string,
) {
  const { status, name, jwt, id, slug } = await repoInstallation(deps, config, repo);
  if (
    status === 404 ||
    typeof id !== "number" ||
    id !== expected
  ) {
    const message = `The App is not installed on ${repo}`;
    throw new WorkerError(409, "APP_NOT_INSTALLED", message);
  }
  if (typeof slug !== "string") {
    throw new WorkerError(502, "GITHUB_UNAVAILABLE", "GitHub returned no App slug");
  }
  return { name, jwt, id, slug };
}

/** The order in which repositories are kept when a token cannot hold them all. */
function byName(a: ListedRepo, b: ListedRepo): number {
  const [x, y] = [a.name.toLowerCase(), b.name.toLowerCase()];
  return x < y ? -1 : Number(x > y);
}

/**
 * A token for the job's repository `repo` and the others `wanted` picks from the
 * listing of the installation's repositories, which is read with a token of the whole
 * installation that never leaves this function. `scope` names them to GitHub. When the
 * listing is longer than `maxListPages` pages, or more than `maxTokenRepos`
 * repositories match, the rest is left out and `limited` says so. Any failure fails the
 * whole token, so no token silently misses a repository.
 */
async function coveringToken(
  deps: GitHubDeps,
  config: Config,
  installation: number,
  repo: string,
  wanted: (listed: ListedRepo) => boolean,
  scope: (name: string, others: ListedRepo[]) => MintOptions,
): Promise<InstallationToken> {
  const { name, jwt, id, slug } = await installationOf(deps, config, installation, repo);
  const listing = await mint(deps, jwt, id);
  const { total, seen, repos } = await installedRepos(deps, listing.token);
  const others = repos.filter(wanted).sort(byName);
  const kept = others.slice(0, maxTokenRepos - 1);
  const minted = await mint(deps, jwt, id, scope(name, kept));
  const cut = seen < total || kept.length < others.length;
  const count = kept.length + 1;
  return {
    ...minted,
    slug,
    repos: count,
    ...(cut ? { limited: { installed: total, checked: seen, kept: count } } : {}),
  };
}

/**
 * A token of `installation` for `repo` (`owner/name`) and every repository in
 * `registered` (that installation's registered `owner/name` values) that the same
 * installation covers, and for no other repository (R4.33). `repo` itself is always
 * included, even when it is no longer registered. A repository the App is not
 * installed on is `409 APP_NOT_INSTALLED`. The App's slug comes from the same
 * installation answer, since only a JWT may read `GET /app`.
 */
export async function installationToken(
  deps: GitHubDeps,
  config: Config,
  installation: number,
  repo: string,
  registered: string[],
): Promise<InstallationToken> {
  const wanted = new Set(registered.map((value) => value.toLowerCase()));
  const own = repo.toLowerCase();
  return coveringToken(deps, config, installation, repo,
    ({ fullName }) => {
      const key = fullName.toLowerCase();
      return key !== own && wanted.has(key);
    },
    (name, others) =>
      ({ repositories: [name, ...others.map((other) => other.name)] }));
}

/**
 * The token of a job on a limited station, minted by GitHub's repository ids, so that
 * neither a rename nor a reused name widens it: the job's repository `repoId` and each
 * repository whose id and current name are those of one in `registered`, the creator's
 * registrations of the station's repositories, and no other (R4.33, R5.59).
 */
export async function namedToken(
  deps: GitHubDeps,
  config: Config,
  installation: number,
  repo: string,
  repoId: number,
  registered: ReadonlyArray<{ repo: string; repoId: number }>,
): Promise<InstallationToken> {
  const key = (name: string, id: unknown) => `${name.toLowerCase()}:${String(id)}`;
  const wanted = new Set(registered.map((item) => key(item.repo, item.repoId)));
  return coveringToken(deps, config, installation, repo,
    ({ id, fullName }) => id !== repoId && wanted.has(key(fullName, id)),
    (_, others) =>
      ({ repositoryIds: [repoId, ...others.map((other) => other.id as number)] }));
}

/**
 * The token of a verification stage's job on a host registered with a code, whose
 * operator need not be the owner: it covers the job's repository only, by its id
 * `repoId` when given, and may only read its contents and write commit statuses, which
 * is all such a job does.
 */
export async function stageToken(
  deps: GitHubDeps,
  config: Config,
  installation: number,
  repo: string,
  repoId?: number,
): Promise<InstallationToken> {
  const { name, jwt, id, slug } = await installationOf(deps, config, installation, repo);
  const permissions = { contents: "read", statuses: "write" } as const;
  const target = repoId === undefined
    ? { repositories: [name] }
    : { repositoryIds: [repoId] };
  const minted = await mint(deps, jwt, id, { ...target, permissions });
  return { ...minted, slug, repos: 1 };
}

/** The GitHub account Nibfin writes as (R4.34). */
export interface Bot {
  login: string;
  id: number;
}

/**
 * The App's bot account `<slug>[bot]` and its user id (R4.60), read with `token`, which
 * `caller` names. By default it is an installation token of the App: it was just
 * minted, so GitHub refusing it is an outage, not a wrong user credential.
 */
export async function botOf(
  deps: GitHubDeps,
  token: string,
  slug: string,
  caller: Caller = "installation",
): Promise<Bot> {
  const path = `/users/${encodeURIComponent(`${slug}[bot]`)}`;
  let answer: Answer;
  try {
    answer = await call(deps, { method: "GET", path, auth: token });
  } catch (error) {
    throw unavailable("Reading the App bot", error, caller);
  }
  const { id, login } = record(answer.data);
  if (typeof id !== "number" || typeof login !== "string") {
    throw new WorkerError(502, "GITHUB_UNAVAILABLE", "GitHub returned no App bot");
  }
  return { login, id };
}
