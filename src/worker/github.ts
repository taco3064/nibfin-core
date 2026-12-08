// The Worker's GitHub calls, with plain fetch: who a gh token belongs to, whether it is
// an active organization member or admin, installation tokens signed with the App key
// for the registered repositories of one installation, the offline limit a repository
// sets in its `.nibfin.json`, the App's bot account and the App's own webhook settings.
// Error text never carries a token, the JWT, the key or a secret.
import {
  defaultOfflineRequeueMinutes,
  offlineRequeueOf,
  type OfflineRequeueSetting,
} from "../config/offline-requeue.ts";
import type { Config } from "./config.ts";
import { WorkerError } from "./http.ts";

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
class CallFailed extends Error {
  readonly status: number;

  constructor(status: number) {
    super(`GitHub answered ${status}`);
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
}

async function attempt(
  deps: GitHubDeps,
  { method, path, auth, body, timeoutMs }: Call,
): Promise<Answer> {
  let response: Response;
  try {
    response = await deps.fetch(`${api}${path}`, {
      method,
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${auth}`,
        "user-agent": "nibfin-worker",
        "x-github-api-version": "2022-11-28",
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      ...(timeoutMs === undefined ? {} : { signal: AbortSignal.timeout(timeoutMs) }),
    });
  } catch {
    return { status: 0, data: undefined };
  }
  const data: unknown = await response.json().catch(() => undefined);
  return { status: response.status, data };
}

/**
 * One GitHub call, retried up to `maxRetries` times after `k²` seconds on any error;
 * a 404 the caller expects (`absent`) is an answer, not an error (R4.39). The last
 * failure throws `CallFailed` with its status.
 */
async function call(
  deps: GitHubDeps,
  request: Call,
  absent = false,
): Promise<Answer> {
  let answer = { status: 0, data: undefined } as Answer;
  for (let k = 0; k <= maxRetries; k += 1) {
    if (k > 0) {
      await deps.wait(k * k);
    }
    answer = await attempt(deps, request);
    const ok = answer.status >= 200 && answer.status < 300;
    if (ok || (absent && answer.status === 404)) {
      return answer;
    }
  }
  throw new CallFailed(answer.status);
}

/** Which credential a failed call used, to name a 401 after it. */
type Caller = "gh" | "app" | "installation";

/**
 * The answer to a call that failed: a gh token GitHub refused is
 * `401 GH_TOKEN_INVALID`, an App JWT it refused `500 APP_AUTH_REJECTED` (the Worker's
 * client ID or key is wrong), anything else, including an installation token the
 * Worker has just minted, `502 GITHUB_UNAVAILABLE`.
 */
function unavailable(what: string, error: unknown, caller: Caller = "gh"): WorkerError {
  const status = error instanceof CallFailed ? error.status : 0;
  if (status === 401 && caller === "app") {
    return new WorkerError(500, "APP_AUTH_REJECTED", "GitHub did not accept the App");
  }
  if (status === 401 && caller === "gh") {
    return new WorkerError(401, "GH_TOKEN_INVALID", "GitHub did not accept the token");
  }
  return new WorkerError(502, "GITHUB_UNAVAILABLE", `${what} failed (${status})`);
}

function record(data: unknown): Record<string, unknown> {
  return typeof data === "object" && data !== null
    ? (data as Record<string, unknown>)
    : {};
}

/** The GitHub user a gh token belongs to. */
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
 * The gh token's user's membership of `org` (`state` `active` or `pending`, `role`
 * `admin`, `member` or `billing_manager`), or undefined for none (404). A token that
 * may not read it is `403 ORG_MEMBERSHIP_UNREADABLE`.
 */
async function membershipOf(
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
        `The token cannot read its membership of ${org} (read:org)`,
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

/** Whether the gh token's user is an active member of `org` (R5.86). */
export async function isActiveMember(
  deps: GitHubDeps,
  token: string,
  org: string,
): Promise<boolean> {
  return (await membershipOf(deps, token, org))?.state === "active";
}

/** Whether the gh token's user is an active admin of `org` (R5.80, R5.88). */
export async function isActiveAdmin(
  deps: GitHubDeps,
  token: string,
  org: string,
): Promise<boolean> {
  const membership = await membershipOf(deps, token, org);
  return membership?.state === "active" && membership.role === "admin";
}

function base64url(bytes: Uint8Array): string {
  let text = "";
  for (const byte of bytes) {
    text += String.fromCharCode(byte);
  }
  return btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function derLength(length: number): number[] {
  if (length < 0x80) {
    return [length];
  }
  const bytes: number[] = [];
  for (let rest = length; rest > 0; rest = Math.floor(rest / 256)) {
    bytes.unshift(rest % 256);
  }
  return [0x80 | bytes.length, ...bytes];
}

function der(tag: number, content: Uint8Array): Uint8Array {
  return new Uint8Array([tag, ...derLength(content.length), ...content]);
}

/** AlgorithmIdentifier of rsaEncryption (1.2.840.113549.1.1.1) with NULL parameters. */
const rsaAlgorithm = [
  0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05,
  0x00,
];

/**
 * The PKCS#8 bytes of the App key. GitHub hands out PKCS#1 (`RSA PRIVATE KEY`), which
 * Web Crypto cannot import, so it is wrapped into a PKCS#8 PrivateKeyInfo; a PKCS#8
 * key is used as it is. Escaped `\n` line breaks are accepted.
 */
export function pkcs8Of(pem: string): Uint8Array<ArrayBuffer> {
  const text = pem.replace(/\\n/g, "\n");
  const match =
    /-----BEGIN (RSA )?PRIVATE KEY-----([A-Za-z0-9+/=\s]+)-----END \1?PRIVATE KEY-----/
      .exec(text);
  if (match === null) {
    throw new WorkerError(500, "APP_KEY_INVALID", "The App private key is not a PEM key");
  }
  const binary = atob(match[2].replace(/\s/g, ""));
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  if (match[1] === undefined) {
    return bytes;
  }
  const version = [0x02, 0x01, 0x00];
  const body = [...version, ...rsaAlgorithm, ...der(0x04, bytes)];
  return new Uint8Array(der(0x30, new Uint8Array(body)));
}

/**
 * A JWT of the App (RS256): issued 60 s in the past, expiring 9 minutes ahead (at
 * most 10 are allowed), with the client ID as issuer.
 */
export async function appJwt(config: Config, now: number): Promise<string> {
  let key: CryptoKey;
  try {
    key = await crypto.subtle.importKey(
      "pkcs8",
      pkcs8Of(config.privateKey),
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["sign"],
    );
  } catch (error) {
    if (error instanceof WorkerError) {
      throw error;
    }
    throw new WorkerError(500, "APP_KEY_INVALID", "The App private key cannot be used");
  }
  const seconds = Math.floor(now / 1000);
  const encode = (value: unknown) =>
    base64url(new TextEncoder().encode(JSON.stringify(value)));
  const unsigned = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({
    iat: seconds - 60,
    exp: seconds + 540,
    iss: config.clientId,
  })}`;
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    key,
    new TextEncoder().encode(unsigned),
  );
  return `${unsigned}.${base64url(new Uint8Array(signature))}`;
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

const perPage = 100;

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
 * The App's installation on `repo`, with the JWT that read it and the repository's
 * name. A repository the App is not installed on is `409 APP_NOT_INSTALLED`.
 */
async function installationOf(deps: GitHubDeps, config: Config, repo: string) {
  const [owner, name] = repo.split("/");
  const jwt = await appJwt(config, deps.now());
  const path = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
  let installation: Answer;
  try {
    installation = await call(
      deps,
      { method: "GET", path: `${path}/installation`, auth: jwt },
      true,
    );
  } catch (error) {
    throw unavailable("Reading the installation", error, "app");
  }
  const { id, app_slug: slug } = record(installation.data);
  if (installation.status === 404 || typeof id !== "number") {
    const message = `The App is not installed on ${repo}`;
    throw new WorkerError(409, "APP_NOT_INSTALLED", message);
  }
  if (typeof slug !== "string") {
    throw new WorkerError(502, "GITHUB_UNAVAILABLE", "GitHub returned no App slug");
  }
  return { name, jwt, id, slug };
}

/**
 * An installation token of the App for `repo` (`owner/name`) and every repository in
 * `registered` (the Worker's registered `owner/name` values) that the same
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
  repo: string,
  registered: string[],
): Promise<InstallationToken> {
  const { name, jwt, id, slug } = await installationOf(deps, config, repo);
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
  repo: string,
): Promise<InstallationToken> {
  const { name, jwt, id, slug } = await installationOf(deps, config, repo);
  const permissions = { contents: "read", statuses: "write" } as const;
  const minted = await mint(deps, jwt, id, { repositories: [name], permissions });
  return { ...minted, slug, repos: 1 };
}

/** How long one attempt of a read of a repository's settings may take. */
export const settingTimeoutMs = 10_000;

/**
 * What a repository's `.nibfin.json` answer means for the offline limit. A directory,
 * a submodule or a symlink GitHub does not follow is no regular file. A file too large
 * to be answered inline has the encoding `none`; an empty file does not.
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
 * `.nibfin.json` of their default branch (R7.14). Without the App's installation on a
 * repository, or without the file, the default applies. Anything else GitHub does not
 * answer throws, so a failed read is never taken for a setting.
 *
 * Each read uses a token that may only read Contents. The reader keeps it in memory and
 * reuses it for the repositories of the same installation; it is never answered, stored
 * or logged. One read makes at most 3 calls.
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
    const file = await read("contents/.nibfin.json", token, "installation");
    return file.status === 404 ? absent : settingOfContents(file.data);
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

/** The App's webhook URL and secret as GitHub holds them. */
export interface HookConfig {
  url: string | null;
  /** Only for comparing inside the Worker; never answered or logged. */
  secret: unknown;
}

/** The App's public identity as `GET /app` reports it. */
export interface AppIdentity {
  slug: string;
  id: number;
}

/**
 * Reads the App itself with `jwt` (`GET /app`), which proves GitHub accepts the key,
 * and returns its slug and id: a refusal is `500 APP_AUTH_REJECTED`, and an answer
 * without a string slug or a numeric id is `502 GITHUB_UNAVAILABLE`.
 */
export async function appIdentity(deps: GitHubDeps, jwt: string): Promise<AppIdentity> {
  let answer: Answer;
  try {
    answer = await call(deps, { method: "GET", path: "/app", auth: jwt });
  } catch (error) {
    throw unavailable("Reading the App", error, "app");
  }
  const { slug, id } = record(answer.data);
  if (typeof slug !== "string" || typeof id !== "number") {
    throw new WorkerError(502, "GITHUB_UNAVAILABLE", "GitHub returned no App slug or id");
  }
  return { slug, id };
}

function hookOf(data: unknown): HookConfig {
  const { url, secret } = record(data);
  return { url: typeof url === "string" ? url : null, secret };
}

/** Whether the App is installed on an account, and on which repositories when it is. */
export type AppInstallation =
  | { installed: false }
  | {
      installed: true;
      repository_selection: string;
      /** The accepted permissions, each name mapped to `read`, `write` or `admin`. */
      permissions: Record<string, string>;
      /** The events the installation is subscribed to. */
      events: string[];
    };

/**
 * Reads the App's installation on a user account or organization with `jwt`
 * (`GET /users/{login}/installation` or `GET /orgs/{login}/installation`, which only
 * the App JWT can read). GitHub's 404 means the App is not installed there.
 */
export async function appInstallation(
  deps: GitHubDeps,
  jwt: string,
  account: { login: string; organization: boolean },
): Promise<AppInstallation> {
  const kind = account.organization ? "orgs" : "users";
  const path = `/${kind}/${encodeURIComponent(account.login)}/installation`;
  let answer: Answer;
  try {
    answer = await call(deps, { method: "GET", path, auth: jwt }, true);
  } catch (error) {
    throw unavailable("Reading the App installation", error, "app");
  }
  if (answer.status === 404) {
    return { installed: false };
  }
  const { id, repository_selection: selection, permissions, events } = record(
    answer.data,
  );
  if (
    typeof id !== "number" ||
    typeof selection !== "string" ||
    !isStringMap(permissions) ||
    !isStringList(events)
  ) {
    const message = "GitHub returned no App installation";
    throw new WorkerError(502, "GITHUB_UNAVAILABLE", message);
  }
  return { installed: true, repository_selection: selection, permissions, events };
}

/** A plain object whose every value is a string. */
function isStringMap(value: unknown): value is Record<string, string> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.values(value).every((item) => typeof item === "string")
  );
}

/** An array of strings. */
function isStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

/** The App's webhook settings (`GET /app/hook/config`). */
export async function hookConfig(deps: GitHubDeps, jwt: string): Promise<HookConfig> {
  let answer: Answer;
  try {
    answer = await call(deps, { method: "GET", path: "/app/hook/config", auth: jwt });
  } catch (error) {
    throw unavailable("Reading the App webhook", error, "app");
  }
  return hookOf(answer.data);
}

/**
 * Sets the App's webhook URL and secret (`PATCH /app/hook/config`), leaving its
 * content type and TLS setting as they are. Writing the same values again changes
 * nothing, so the call's retries are safe (R1.12).
 */
export async function updateHookConfig(
  deps: GitHubDeps,
  jwt: string,
  hook: { url: string; secret: string },
): Promise<void> {
  try {
    await call(deps, {
      method: "PATCH",
      path: "/app/hook/config",
      auth: jwt,
      body: { url: hook.url, secret: hook.secret },
    });
  } catch (error) {
    throw unavailable("Updating the App webhook", error, "app");
  }
}
