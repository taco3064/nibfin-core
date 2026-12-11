// The Worker's GitHub calls, with plain fetch: who a user access token belongs to, which
// installations it reaches, what they accepted of the App and which repositories they
// cover, what its user may do in a repository and organization memberships (read with
// the user token or as the App), an installation's account, installation tokens signed
// with the App key for the registered repositories of one installation, the offline
// limit a repository sets in its `.nibfin/settings.json` and the App's bot account. Error
// text never carries a token, the JWT, the key or a secret.
import {
  defaultOfflineRequeueMinutes,
  offlineRequeueOf,
  type OfflineRequeueSetting,
} from "../config/offline-requeue.ts";
import { configFileName, legacyConfigFileName } from "../config/file-name.ts";
import { appJwt } from "./app-jwt.ts";
import type { Config } from "./config.ts";
import { WorkerError } from "./http.ts";
import { type RepositorySettings, settingsOf } from "./init-settings.ts";
import { OutOfRoom } from "./subrequests.ts";

/** What the calls need from the platform; tests pass fakes. */
export interface GitHubDeps {
  fetch: typeof fetch;
  /** Waits `seconds` inside the running request; no timer outlives it (R1.15). */
  wait: (seconds: number) => Promise<void>;
  /** Milliseconds since the epoch. */
  now: () => number;
}

export const realDeps: GitHubDeps = {
  fetch: (input, init) => fetch(input, init),
  wait: (seconds) => new Promise((resolve) => setTimeout(resolve, seconds * 1000)),
  now: () => Date.now(),
};

/** Retries of one GitHub call after its first attempt, for any error (R4.37). */
export const maxRetries = 3;

const api = "https://api.github.com";

interface Answer {
  status: number;
  data: unknown;
}

/** A GitHub call that failed after its retries; `status` 0 when no answer came. */
export class CallFailed extends Error {
  readonly status: number;

  /** `message` is what GitHub's last answer said, if it said anything. */
  constructor(status: number, message?: string) {
    super(message ?? `GitHub answered ${status}`);
    this.status = status;
  }
}

interface Call {
  method: string;
  path: string;
  auth: string;
  body?: unknown;
  /** Ends each attempt that takes longer; without it only GitHub ends one. */
  timeoutMs?: number;
  /**
   * For a write that creates something: whether it took effect, read before it is sent
   * again and after the last failure, so that a lost answer creates nothing twice
   * (R4.38).
   */
  done?: () => Promise<boolean>;
  /** The `accept` header, for another representation than the default JSON. */
  accept?: string;
  /**
   * Whether a 2xx body is an answer; one that is not is retried like any failure, as
   * for a GraphQL error GitHub answers with 200. Without it every 2xx is an answer.
   */
  answered?: (data: unknown) => boolean;
}

async function attempt(
  deps: GitHubDeps,
  { method, path, auth, body, timeoutMs, accept }: Call,
): Promise<Answer> {
  let response: Response;
  try {
    response = await deps.fetch(`${api}${path}`, {
      method,
      headers: {
        accept: accept ?? "application/vnd.github+json",
        authorization: `Bearer ${auth}`,
        "user-agent": "nibfin-worker",
        "x-github-api-version": "2022-11-28",
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      ...(timeoutMs === undefined ? {} : { signal: AbortSignal.timeout(timeoutMs) }),
    });
  } catch (error) {
    // Not an answer of GitHub's to retry: the caller has no subrequest left.
    if (error instanceof OutOfRoom) {
      throw error;
    }
    return { status: 0, data: undefined };
  }
  const data: unknown = await response.json().catch(() => undefined);
  return { status: response.status, data };
}

/**
 * One GitHub call, retried up to `maxRetries` times after `k²` seconds on any error;
 * a 404 the caller expects (`absent`) is an answer, not an error (R4.39). The last
 * failure throws `CallFailed` with its status. A write found `done` answers without data.
 */
export async function call(
  deps: GitHubDeps,
  request: Call,
  absent = false,
): Promise<Answer> {
  let answer = { status: 0, data: undefined } as Answer;
  for (let k = 0; k <= maxRetries; k += 1) {
    if (k > 0) {
      await deps.wait(k * k);
      if (await request.done?.()) {
        return { status: 200, data: undefined };
      }
    }
    answer = await attempt(deps, request);
    const ok = answer.status >= 200 && answer.status < 300 &&
      (request.answered?.(answer.data) ?? true);
    if (ok || (absent && answer.status === 404)) {
      return answer;
    }
  }
  if (await request.done?.()) {
    return { status: 200, data: undefined };
  }
  const { message } = record(answer.data);
  const said = typeof message === "string" ? message : undefined;
  throw new CallFailed(answer.status, said);
}

/** The tokens of a user authorization of the App; lifetimes are in seconds. */
export interface UserTokens {
  accessToken: string;
  expiresIn?: number;
  refreshToken?: string;
  refreshExpiresIn?: number;
}

const tokenUrl = "https://github.com/login/oauth/access_token";

/**
 * A user access token of the App for an authorization code or a refresh token, retried
 * like every GitHub call (R4.37). GitHub tells some failures with a 200 answer holding
 * `error`, so only an answer with a token counts.
 */
export async function userTokens(
  deps: GitHubDeps,
  form: Record<string, string>,
): Promise<UserTokens> {
  for (let k = 0; k <= maxRetries; k += 1) {
    if (k > 0) {
      await deps.wait(k * k);
    }
    let data: unknown;
    try {
      const response = await deps.fetch(tokenUrl, {
        method: "POST",
        headers: {
          accept: "application/json",
          "content-type": "application/json",
          "user-agent": "nibfin-worker",
        },
        body: JSON.stringify(form),
      });
      data = response.ok ? await response.json() : undefined;
    } catch {
      data = undefined;
    }
    const answer = record(data);
    const text = (name: string) => {
      const found = answer[name];
      return typeof found === "string" ? found : undefined;
    };
    const seconds = (name: string) => {
      const found = answer[name];
      return typeof found === "number" ? found : undefined;
    };
    const accessToken = text("access_token");
    if (accessToken !== undefined) {
      return {
        accessToken,
        expiresIn: seconds("expires_in"),
        refreshToken: text("refresh_token"),
        refreshExpiresIn: seconds("refresh_token_expires_in"),
      };
    }
  }
  throw new WorkerError(502, "GITHUB_UNAVAILABLE", "GitHub issued no user token");
}

/** Which credential a failed call used, to name a 401 after it. */
type Caller = "user" | "app" | "installation";

/**
 * The answer to a call that failed: a user token GitHub refused is
 * `401 USER_TOKEN_INVALID`, an App JWT it refused `500 APP_AUTH_REJECTED` (the Worker's
 * client ID or key is wrong), anything else, including an installation token the
 * Worker has just minted, `502 GITHUB_UNAVAILABLE`.
 */
export function unavailable(
  what: string,
  error: unknown,
  caller: Caller = "user",
): WorkerError {
  if (error instanceof OutOfRoom) {
    throw error;
  }
  const status = error instanceof CallFailed ? error.status : 0;
  if (status === 401 && caller === "app") {
    return new WorkerError(500, "APP_AUTH_REJECTED", "GitHub did not accept the App");
  }
  if (status === 401 && caller === "user") {
    return new WorkerError(401, "USER_TOKEN_INVALID", "GitHub did not accept the token");
  }
  return new WorkerError(502, "GITHUB_UNAVAILABLE", `${what} failed (${status})`);
}

export function record(data: unknown): Record<string, unknown> {
  return typeof data === "object" && data !== null
    ? (data as Record<string, unknown>)
    : {};
}

/** The GitHub user a user access token belongs to. */
export async function userOf(
  deps: GitHubDeps,
  token: string,
): Promise<{ id: number; login: string }> {
  let answer: Answer;
  try {
    answer = await call(deps, { method: "GET", path: "/user", auth: token });
  } catch (error) {
    throw unavailable("Reading the user", error);
  }
  const { id, login } = record(answer.data);
  if (typeof id !== "number" || typeof login !== "string") {
    throw new WorkerError(502, "GITHUB_UNAVAILABLE", "GitHub returned no user");
  }
  return { id, login };
}

/**
 * The token user's membership of `org` (`state` `active` or `pending`, `role`
 * `admin`, `member` or `billing_manager`), or undefined for none (404). A token that
 * may not read it is `403 ORG_MEMBERSHIP_UNREADABLE`.
 */
export async function membershipOf(
  deps: GitHubDeps,
  token: string,
  org: string,
): Promise<{ state: unknown; role: unknown } | undefined> {
  const path = `/user/memberships/orgs/${encodeURIComponent(org)}`;
  let answer: Answer;
  try {
    answer = await call(deps, { method: "GET", path, auth: token }, true);
  } catch (error) {
    if (error instanceof CallFailed && error.status === 403) {
      throw new WorkerError(
        403,
        "ORG_MEMBERSHIP_UNREADABLE",
        `The App cannot read the membership of ${org} (organization permission Members)`,
      );
    }
    throw unavailable("Reading the membership", error);
  }
  if (answer.status === 404) {
    return undefined;
  }
  const { state, role } = record(answer.data);
  return { state, role };
}

export interface RepositoryAccess extends RepositorySettings {
  fullName: string;
  writable: boolean;
  admin: boolean;
  defaultBranch: string;
}

/**
 * The token user's access to the repository `repo` (`owner/name`): the name GitHub
 * answers, which differs from `repo` after a redirect for a renamed or moved one,
 * whether the user may write to it or is its admin, its default branch and the settings
 * `init` changes, as far as GitHub reports them. Undefined for a 404: there is no such
 * repository, or the user cannot see it. Any other failure, a 403 included, since
 * GitHub also answers that for rate limits, says nothing about the user's access.
 */
export async function repoAccess(
  deps: GitHubDeps,
  token: string,
  repo: string,
): Promise<RepositoryAccess | undefined> {
  const [owner, name] = repo.split("/");
  const path = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
  let answer: Answer;
  try {
    answer = await call(deps, { method: "GET", path, auth: token }, true);
  } catch (error) {
    throw unavailable("Reading the repository", error);
  }
  if (answer.status === 404) {
    return undefined;
  }
  const data = record(answer.data);
  const { full_name: fullName, permissions, default_branch: branch } = data;
  if (
    typeof fullName !== "string" ||
    typeof permissions !== "object" ||
    permissions === null
  ) {
    const message = "GitHub returned no repository permissions";
    throw new WorkerError(502, "GITHUB_UNAVAILABLE", message);
  }
  const { push, maintain, admin } = record(permissions);
  return {
    fullName,
    writable: [push, maintain, admin].includes(true),
    admin: admin === true,
    defaultBranch: textOf(branch),
    ...settingsOf(data),
  };
}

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

/**
 * Pages of `GET /user/installations` read, 100 a page. With the other reads that
 * identify a caller and their retries this stays, beside the offline-limit reads of
 * the same event, within 50 subrequests.
 */
export const maxInstallationPages = 3;

/**
 * The pages of the installations the token's user reaches. GitHub answers this only
 * for a user access token of the App that asks, and lists only that App's
 * installations.
 */
async function* installationPages(deps: GitHubDeps, token: string) {
  for (let page = 1; page <= maxInstallationPages; page += 1) {
    const path = `/user/installations?per_page=${perPage}&page=${page}`;
    let answer: Answer;
    try {
      answer = await call(deps, { method: "GET", path, auth: token });
    } catch (error) {
      throw unavailable("Listing the user's installations", error);
    }
    const { installations } = record(answer.data);
    if (!Array.isArray(installations)) {
      const message = "GitHub returned no installation list";
      throw new WorkerError(502, "GITHUB_UNAVAILABLE", message);
    }
    yield installations.map(record);
    if (installations.length < perPage) {
      break;
    }
  }
}

/** Whether the token's user reaches installation `id`. */
export async function reachesInstallation(
  deps: GitHubDeps,
  token: string,
  id: number,
): Promise<boolean> {
  for await (const installations of installationPages(deps, token)) {
    if (installations.some((item) => item.id === id)) {
      return true;
    }
  }
  return false;
}

/**
 * An installation the token's user reaches: the account it is on and what it has
 * accepted of the App.
 */
export interface UserInstallation {
  id: number;
  account: { login: string; type: string };
  permissions: Record<string, string>;
  events: string[];
  /** The installation's settings page, where its admin accepts new permissions. */
  htmlUrl: string;
  repositorySelection: string;
}

const textOf = (value: unknown) => (typeof value === "string" ? value : "");

/** The entries of `data` that hold text, as GitHub names permission levels. */
function textValues(data: unknown): Record<string, string> {
  return Object.fromEntries(
    Object.entries(record(data))
      .filter((entry): entry is [string, string] => typeof entry[1] === "string"),
  );
}

function texts(data: unknown): string[] {
  return Array.isArray(data)
    ? data.filter((item): item is string => typeof item === "string")
    : [];
}

/** Every installation of the App the token's user reaches, as far as the pages go. */
export async function userInstallations(
  deps: GitHubDeps,
  token: string,
): Promise<UserInstallation[]> {
  const reached: UserInstallation[] = [];
  for await (const installations of installationPages(deps, token)) {
    for (const item of installations) {
      const { id, account } = item;
      const { login, type } = record(account);
      if (
        typeof id !== "number" ||
        typeof login !== "string" ||
        typeof type !== "string"
      ) {
        const message = "GitHub returned no installation account";
        throw new WorkerError(502, "GITHUB_UNAVAILABLE", message);
      }
      reached.push({
        id,
        account: { login, type },
        permissions: textValues(item.permissions),
        events: texts(item.events),
        htmlUrl: textOf(item.html_url),
        repositorySelection: textOf(item.repository_selection),
      });
    }
  }
  return reached;
}

/** A repository the token's user has explicit access to, and how far. */
export interface ReachedRepo {
  id: number;
  fullName: string;
  /** Write or higher. */
  writable: boolean;
  admin: boolean;
}

/**
 * Which of the repositories `asked` (`owner/name`, matched without case, or GitHub
 * id) installation `id` covers and the token's user has explicit access to, by what
 * was asked. `complete` is false when the pages read did not hold every repository
 * and an asked one was not among them.
 */
export async function accessibleRepos(
  deps: GitHubDeps,
  token: string,
  id: number,
  asked: ReadonlyArray<string | number>,
): Promise<{ found: Map<string | number, ReachedRepo>; complete: boolean }> {
  const keyOf = (value: string | number) =>
    typeof value === "string" ? value.toLowerCase() : value;
  const missing = new Map(asked.map((value) => [keyOf(value), value]));
  const found = new Map<string | number, ReachedRepo>();
  let total = 0;
  let seen = 0;
  for (let page = 1; page <= maxInstallationPages && missing.size > 0; page += 1) {
    const query = `per_page=${perPage}&page=${page}`;
    const path = `/user/installations/${id}/repositories?${query}`;
    let answer: Answer;
    try {
      answer = await call(deps, { method: "GET", path, auth: token });
    } catch (error) {
      throw unavailable("Listing the installation's repositories", error);
    }
    const { total_count: count, repositories } = record(answer.data);
    if (typeof count !== "number" || !Array.isArray(repositories)) {
      const message = "GitHub returned no repository list";
      throw new WorkerError(502, "GITHUB_UNAVAILABLE", message);
    }
    total = count;
    seen += repositories.length;
    for (const item of repositories) {
      const { id: repoId, full_name: name, permissions } = record(item);
      const { push, maintain, admin } = record(permissions);
      const repo: ReachedRepo = {
        id: typeof repoId === "number" ? repoId : 0,
        fullName: textOf(name),
        writable: [push, maintain, admin].includes(true),
        admin: admin === true,
      };
      for (const key of [keyOf(repo.fullName), repo.id]) {
        const wanted = missing.get(key);
        if (wanted !== undefined) {
          found.set(wanted, repo);
          missing.delete(key);
        }
      }
    }
    if (repositories.length < perPage) {
      break;
    }
  }
  return { found, complete: missing.size === 0 || seen >= total };
}

/**
 * Which of the repositories `asked` (`owner/name`) installation `id` covers and the
 * token's user has explicit access to; `complete` as in `accessibleRepos`.
 */
export async function coveredRepos(
  deps: GitHubDeps,
  token: string,
  id: number,
  asked: readonly string[],
): Promise<{ repos: string[]; complete: boolean }> {
  const { found, complete } = await accessibleRepos(deps, token, id, asked);
  return { repos: [...found.keys()].map(String), complete };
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

export const perPage = 100;

/** What narrows a minted token, and how long each attempt to mint it may take. */
interface MintOptions {
  repositories?: string[];
  permissions?: Record<string, "read" | "write">;
  timeoutMs?: number;
}

/**
 * Mints a token of installation `id` with the App JWT. `repositories` limits it to
 * those names and `permissions` to those permissions; without them it covers the whole
 * installation with all of the App's permissions.
 */
async function mint(
  deps: GitHubDeps,
  jwt: string,
  id: number,
  { repositories, permissions, timeoutMs }: MintOptions = {},
): Promise<{ token: string; expires_at: string }> {
  const narrowed = repositories !== undefined || permissions !== undefined;
  let minted: Answer;
  try {
    minted = await call(deps, {
      method: "POST",
      path: `/app/installations/${id}/access_tokens`,
      auth: jwt,
      timeoutMs,
      ...(narrowed ? { body: { repositories, permissions } } : {}),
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

/**
 * The repositories an installation covers (`GET /installation/repositories`, read
 * with a token of that installation), at most `maxListPages` pages of them, with the
 * total GitHub reports and how many entries the pages read held.
 */
async function installedRepos(
  deps: GitHubDeps,
  token: string,
): Promise<{ total: number; seen: number; repos: { name: string; fullName: string }[] }> {
  const repos: { name: string; fullName: string }[] = [];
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
      const { name, full_name: fullName } = record(item);
      if (typeof name === "string" && typeof fullName === "string") {
        repos.push({ name, fullName });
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

/**
 * A token of `installation` for `repo` (`owner/name`) and every repository in
 * `registered` (that installation's registered `owner/name` values) that the same
 * installation covers, and for no other repository (R4.33). `repo` itself is always
 * included, even when it is no longer registered. A repository the App is not
 * installed on is `409 APP_NOT_INSTALLED`. The App's slug comes from the same
 * installation answer, since only a JWT may read `GET /app`.
 *
 * The installation's repositories are learnt by listing them with a token of the
 * whole installation, which never leaves this function. When the listing is longer
 * than `maxListPages` pages, or more than `maxTokenRepos` repositories match, the
 * rest is left out and `limited` says so. Any failure fails the whole token, so no
 * token silently misses a registered repository.
 */
export async function installationToken(
  deps: GitHubDeps,
  config: Config,
  installation: number,
  repo: string,
  registered: string[],
): Promise<InstallationToken> {
  const { name, jwt, id, slug } = await installationOf(deps, config, installation, repo);
  const listing = await mint(deps, jwt, id);
  const { total, seen, repos } = await installedRepos(deps, listing.token);
  const wanted = new Set(registered.map((value) => value.toLowerCase()));
  const own = repo.toLowerCase();
  const others = repos
    .filter(({ fullName }) => {
      const key = fullName.toLowerCase();
      return key !== own && wanted.has(key);
    })
    .map(({ name: listed }) => listed)
    .sort((a, b) => {
      const [x, y] = [a.toLowerCase(), b.toLowerCase()];
      return x < y ? -1 : Number(x > y);
    });
  const kept = others.slice(0, maxTokenRepos - 1);
  const names = [name, ...kept];
  const minted = await mint(deps, jwt, id, { repositories: names });
  const cut = seen < total || kept.length < others.length;
  return {
    ...minted,
    slug,
    repos: names.length,
    ...(cut ? { limited: { installed: total, checked: seen, kept: names.length } } : {}),
  };
}

/**
 * The token of a verification stage's job on a host registered with a code, whose
 * operator need not be the owner: it covers the job's repository only, and may only
 * read its contents and write commit statuses, which is all such a job does.
 */
export async function stageToken(
  deps: GitHubDeps,
  config: Config,
  installation: number,
  repo: string,
): Promise<InstallationToken> {
  const { name, jwt, id, slug } = await installationOf(deps, config, installation, repo);
  const permissions = { contents: "read", statuses: "write" } as const;
  const minted = await mint(deps, jwt, id, { repositories: [name], permissions });
  return { ...minted, slug, repos: 1 };
}

/**
 * The GitHub id of the repository `repo` (`owner/name`), read with a token that is
 * narrowed to it and may only read its metadata. The token is neither answered,
 * stored nor logged. At most 3 calls.
 */
export async function repoIdOf(
  deps: GitHubDeps,
  config: Config,
  installation: number,
  repo: string,
): Promise<number> {
  const { name, jwt, id } = await installationOf(deps, config, installation, repo);
  const permissions = { metadata: "read" } as const;
  const { token } = await mint(deps, jwt, id, { repositories: [name], permissions });
  const path = `/repos/${repo.split("/").map(encodeURIComponent).join("/")}`;
  let answer: Answer;
  try {
    answer = await call(deps, { method: "GET", path, auth: token });
  } catch (error) {
    throw unavailable("Reading the repository", error, "installation");
  }
  const { id: repoId } = record(answer.data);
  if (typeof repoId !== "number") {
    throw new WorkerError(502, "GITHUB_UNAVAILABLE", "GitHub returned no repository");
  }
  return repoId;
}

/** How long one attempt of a read of a repository's settings may take. */
export const settingTimeoutMs = 10_000;

/**
 * What a repository's `.nibfin/settings.json` answer means for the offline limit. A
 * directory, a submodule or a symlink GitHub does not follow is no regular file. A file
 * too large to be answered inline has the encoding `none`; an empty file does not.
 */
function settingOfContents(data: unknown): OfflineRequeueSetting {
  if (Array.isArray(data)) {
    return { problem: "CONFIG_NOT_FILE" };
  }
  const { type, encoding, content } = record(data);
  if (typeof type === "string" && type !== "file") {
    return { problem: "CONFIG_NOT_FILE" };
  }
  if (type === "file" && encoding === "none") {
    return { problem: "CONFIG_TOO_LARGE" };
  }
  if (type === "file" && encoding === "base64" && typeof content === "string") {
    const bytes = Uint8Array.from(atob(content), (char) => char.charCodeAt(0));
    // A byte order mark is kept, so the file is judged as Core reads it.
    const text = new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
    return offlineRequeueOf(text);
  }
  throw new WorkerError(502, "GITHUB_UNAVAILABLE", "GitHub returned no file");
}

/**
 * A reader of the offline limit that repositories (`owner/name`) set in the
 * `.nibfin/settings.json` of their default branch (R7.14). Without the App's installation
 * on a repository, or without the file, the default applies. Anything else GitHub does
 * not answer throws, so a failed read is never taken for a setting.
 *
 * Each read uses a token that may only read Contents. The reader keeps it in memory and
 * reuses it for the repositories of the same installation; it is never answered, stored
 * or logged. One read makes at most 4 calls: a repository without the settings file is
 * also asked for the old root file, to tell its owner to move it.
 */
export function settingReader(
  deps: GitHubDeps,
  config: Config,
): (repo: string) => Promise<OfflineRequeueSetting> {
  const tokens = new Map<number, string>();
  const timeoutMs = settingTimeoutMs;
  const absent = { minutes: defaultOfflineRequeueMinutes };
  return async (repo) => {
    const [owner, name] = repo.split("/");
    const jwt = await appJwt(config, deps.now());
    const path = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
    const read = async (what: string, auth: string, caller: Caller) => {
      const request: Call = { method: "GET", path: `${path}/${what}`, auth, timeoutMs };
      try {
        return await call(deps, request, true);
      } catch (error) {
        throw unavailable("Reading the repository's settings", error, caller);
      }
    };
    const installation = await read("installation", jwt, "app");
    if (installation.status === 404) {
      return absent;
    }
    const { id } = record(installation.data);
    if (typeof id !== "number") {
      throw new WorkerError(502, "GITHUB_UNAVAILABLE", "GitHub returned no installation");
    }
    let token = tokens.get(id);
    if (token === undefined) {
      const options = { permissions: { contents: "read" as const }, timeoutMs };
      token = (await mint(deps, jwt, id, options)).token;
      tokens.set(id, token);
    }
    const contents = (file: string) =>
      read(`contents/${file}`, token, "installation");
    const file = await contents(configFileName);
    if (file.status !== 404) {
      return settingOfContents(file.data);
    }
    const old = await contents(legacyConfigFileName);
    return old.status === 404 ? absent : { problem: "CONFIG_MOVED" };
  };
}

/** The GitHub account Nibfin writes as (R4.34). */
export interface Bot {
  login: string;
  id: number;
}

/**
 * The App's bot account `<slug>[bot]` and its user id, read with an installation
 * token of the App (R4.60). The token was just minted, so GitHub refusing it is an
 * outage, not a wrong user credential.
 */
export async function botOf(deps: GitHubDeps, token: string, slug: string): Promise<Bot> {
  const path = `/users/${encodeURIComponent(`${slug}[bot]`)}`;
  let answer: Answer;
  try {
    answer = await call(deps, { method: "GET", path, auth: token });
  } catch (error) {
    throw unavailable("Reading the App bot", error, "installation");
  }
  const { id, login } = record(answer.data);
  if (typeof id !== "number" || typeof login !== "string") {
    throw new WorkerError(502, "GITHUB_UNAVAILABLE", "GitHub returned no App bot");
  }
  return { login, id };
}
