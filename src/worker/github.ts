// The Worker's shared GitHub client, with plain fetch: one call with its retries, the
// error it answers when a call fails, named by the credential it was made with, and the
// helpers that read GitHub's answers. The calls themselves are in the modules that make
// them, by credential. Error text never carries a token, the JWT, the key or a secret.
import { WorkerError } from "./http.ts";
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

export interface Answer {
  status: number;
  data: unknown;
  /** The `Link` header, which names the further pages of a listing. */
  link?: string;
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

export interface Call {
  method: string;
  path: string;
  auth: string;
  /** How `auth` is sent: `Basic` only where GitHub asks for the App's client secret. */
  scheme?: "Bearer" | "Basic";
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
  /**
   * Error statuses that are an answer here, as the 410 of a deleted Issue, taken on the
   * first attempt like a 404 with `absent`.
   */
  answers?: readonly number[];
}

export async function attempt(
  deps: GitHubDeps,
  { method, path, auth, scheme, body, timeoutMs, accept }: Call,
): Promise<Answer> {
  let response: Response;
  try {
    response = await deps.fetch(`${api}${path}`, {
      method,
      headers: {
        accept: accept ?? "application/vnd.github+json",
        authorization: `${scheme ?? "Bearer"} ${auth}`,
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
  const link = response.headers.get("link");
  return { status: response.status, data, ...(link === null ? {} : { link }) };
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
    if (ok || (absent && answer.status === 404) ||
      request.answers?.includes(answer.status) === true) {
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

/** Which credential a failed call used, to name a 401 after it. */
export type Caller = "user" | "app" | "installation";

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

/** `data` when it is an object, else an empty one. */
export function record(data: unknown): Record<string, unknown> {
  return typeof data === "object" && data !== null
    ? (data as Record<string, unknown>)
    : {};
}

/** Entries asked for in one page of a GitHub list, the most it answers. */
export const perPage = 100;

/** `value` when it is text, else empty. */
export const textOf = (value: unknown) => (typeof value === "string" ? value : "");

/** The entries of `data` that hold text, as GitHub names permission levels. */
export function textValues(data: unknown): Record<string, string> {
  return Object.fromEntries(
    Object.entries(record(data))
      .filter((entry): entry is [string, string] => typeof entry[1] === "string"),
  );
}

/** The entries of `data` that are text, when it is a list. */
export function texts(data: unknown): string[] {
  return Array.isArray(data)
    ? data.filter((item): item is string => typeof item === "string")
    : [];
}
