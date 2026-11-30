// The Worker's GitHub calls, with plain fetch: who a gh token belongs to, whether it is
// an active organization member, and repository-scoped installation tokens signed
// with the App key. Error text never carries a token, the JWT or the key.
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
}

async function attempt(
  deps: GitHubDeps,
  { method, path, auth, body }: Call,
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

/**
 * The answer to a call that failed: a gh token GitHub refused is
 * `401 GH_TOKEN_INVALID`, an App JWT it refused `500 APP_AUTH_REJECTED` (the Worker's
 * client ID or key is wrong), anything else `502 GITHUB_UNAVAILABLE`.
 */
function unavailable(what: string, error: unknown, app = false): WorkerError {
  const status = error instanceof CallFailed ? error.status : 0;
  if (status === 401 && app) {
    return new WorkerError(500, "APP_AUTH_REJECTED", "GitHub did not accept the App");
  }
  if (status === 401) {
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
 * Whether the gh token's user is an active member of `org`: a 404 is no, and a token
 * that may not read the membership is `403 ORG_MEMBERSHIP_UNREADABLE`.
 */
export async function isActiveMember(
  deps: GitHubDeps,
  token: string,
  org: string,
): Promise<boolean> {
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
  return answer.status !== 404 && record(answer.data).state === "active";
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

/** A short-lived installation token and when it expires. */
export interface InstallationToken {
  token: string;
  expires_at: string;
}

/**
 * An installation token of the App for `repo` (`owner/name`) alone (R4.33): a
 * repository the App is not installed on is `409 APP_NOT_INSTALLED`.
 */
export async function installationToken(
  deps: GitHubDeps,
  config: Config,
  repo: string,
): Promise<InstallationToken> {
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
    throw unavailable("Reading the installation", error, true);
  }
  const id = record(installation.data).id;
  if (installation.status === 404 || typeof id !== "number") {
    const message = `The App is not installed on ${repo}`;
    throw new WorkerError(409, "APP_NOT_INSTALLED", message);
  }
  let minted: Answer;
  try {
    minted = await call(deps, {
      method: "POST",
      path: `/app/installations/${id}/access_tokens`,
      auth: jwt,
      body: { repositories: [name] },
    });
  } catch (error) {
    throw unavailable("Minting the token", error, true);
  }
  const { token, expires_at: expiresAt } = record(minted.data);
  if (typeof token !== "string" || typeof expiresAt !== "string") {
    throw new WorkerError(502, "GITHUB_UNAVAILABLE", "GitHub returned no token");
  }
  return { token, expires_at: expiresAt };
}
