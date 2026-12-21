import { isReadRequest } from "./read-cache.ts";
import {
  type ActingClient,
  type Actor,
  type ClientOptions,
  buildOctokit,
  type NibfinOctokit,
  withActor,
} from "./client.ts";
import {
  answerRecordQuery,
  operationOf,
  recordOperations,
  type RestGet,
} from "./fake-issue-record.test.ts";

/** Test support: a fake GitHub REST API behind a real Octokit (no network). */

export const fakeToken = "ghs_fakeTokenThatMustNeverBeLogged";
export const fakeActor: Actor = { id: 42, login: "nibfin-bot" };
export const repo = { owner: "acme", repo: "app" };

export interface FakeRequest {
  method: string;
  /** The decoded path, such as `/repos/acme/app/git/ref/heads/nibfin/issue-1`. */
  path: string;
  query: URLSearchParams;
  body: unknown;
  headers: Record<string, string>;
}

export interface FakeResponse {
  status?: number;
  data?: unknown;
  headers?: Record<string, string>;
}

type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

export type Handler = (request: FakeRequest) => FakeResponse | Promise<FakeResponse>;
export type Route = Handler | FakeResponse;

export interface FakeGitHub {
  client: NibfinOctokit & ActingClient;
  /** The lines the client wrote to the Job log (retries). */
  log: string[];
  /** The seconds each retry waited (instantly). */
  waits: number[];
  calls: FakeRequest[];
  /**
   * Calls other than GET and GraphQL queries (mutations included), without the
   * writes of the token-usage comment, which every agent run adds to a stage's own
   * (`calls` has them).
   */
  writes: () => FakeRequest[];
  routes: Map<string, Route>;
}

function isUsageWrite({ body }: FakeRequest): boolean {
  const text = (body as { body?: unknown } | undefined)?.body;
  return typeof text === "string" && text.startsWith("<!-- nibfin:usage -->");
}

const pullListPath = /^\/repos\/[^/]+\/[^/]+\/pulls$/;

/** Keeps each pull request a `GET …/pulls` list answered with, by path. */
function rememberPulls(
  request: FakeRequest,
  response: FakeResponse,
  listed: Map<string, unknown>,
): void {
  if (request.method !== "GET" || !pullListPath.test(request.path)) {
    return;
  }
  for (const pull of Array.isArray(response.data) ? response.data : []) {
    listed.set(`${request.path}/${(pull as { number: number }).number}`, pull);
  }
}

/**
 * An unrouted `GET …/pulls/{n}` answers with the pull request a list answered with
 * earlier, mergeable unless it says otherwise; `undefined` for anything else.
 */
function listedPull(
  request: FakeRequest,
  listed: Map<string, unknown>,
): FakeResponse | undefined {
  const pull = request.method === "GET" ? listed.get(request.path) : undefined;
  if (pull === undefined) {
    return undefined;
  }
  const size = { title: "Change", additions: 5, deletions: 2, changed_files: 1 };
  const detail = { mergeable: true, mergeable_state: "clean", ...size };
  return { data: { ...detail, ...(pull as object) } };
}

const repositoryPath = /^\/repos\/[^/]+\/[^/]+$/;
const configPath = /^\/repos\/[^/]+\/[^/]+\/contents\/\.nibfin\/settings\.json$/;

/** The contents API's answer for a `.nibfin/settings.json` that holds `text`. */
export const configFile = (text: string): FakeResponse => ({
  data: {
    type: "file",
    encoding: "base64",
    content: Buffer.from(text).toString("base64"),
  },
});

/** Makes acme/app deliver by after-merge verification, whatever it holds besides. */
export function verifyAfterMerge(github: FakeGitHub, text = "{}"): void {
  const route = "GET /repos/acme/app/contents/.nibfin/settings.json";
  github.routes.set(route, configFile(text));
}

/**
 * What an unrouted read of a repository or its settings file answers: default branch
 * `main` and the traditional delivery mode, so tests of CI and CD need no routes for
 * the mode. A test of after-merge verification routes the file itself.
 */
export function deliveryDefault(request: FakeRequest): FakeResponse | undefined {
  if (request.method !== "GET") {
    return undefined;
  }
  if (configPath.test(request.path)) {
    return configFile('{ "waitForCi": true }');
  }
  return repositoryPath.test(request.path)
    ? { data: { default_branch: "main" } }
    : undefined;
}

/**
 * A fake API: routes are keyed `"<METHOD> <decoded path>"`; others answer 404. Nibfin's
 * Issue-record GraphQL queries are answered from the REST routes (see
 * `fake-issue-record.test.ts`) unless a route `"GRAPHQL <operation>"` answers them
 * (a handler may return `undefined` to leave a request to the REST routes). An
 * unrouted `GET …/pulls/{n}` answers with that pull request as a list answered it,
 * mergeable unless the list item says otherwise. `GET /rate_limit` answers with no limit
 * exhausted unless a route replaces it, and an unrouted repository or settings file
 * read gives the traditional delivery mode (`deliveryDefault`).
 */
export function fakeGitHub(routes: Record<string, Route> = {}): FakeGitHub {
  const table = new Map<string, Route>([
    [rateLimitRoute, rateLimitAnswer()],
    ...Object.entries(routes),
  ]);
  const calls: FakeRequest[] = [];
  const listed = new Map<string, unknown>();
  const answer = async (request: FakeRequest): Promise<FakeResponse> => {
    const route = table.get(`${request.method} ${request.path}`);
    if (route === undefined) {
      return (
        listedPull(request, listed) ??
        deliveryDefault(request) ?? { status: 404, data: { message: "Not Found" } }
      );
    }
    const response = typeof route === "function" ? await route(request) : route;
    rememberPulls(request, response, listed);
    return response;
  };
  const restGet: RestGet = async (path, query = {}) => {
    const response = await answer({
      method: "GET",
      path,
      query: new URLSearchParams(query),
      body: undefined,
      headers: {},
    });
    return {
      status: response.status ?? 200,
      data: response.data,
      headers: response.headers,
    };
  };
  const route = async (request: FakeRequest): Promise<FakeResponse> => {
    const operation = request.path === "/graphql" ? operationOf(request.body) : undefined;
    if (operation === undefined || !recordOperations.includes(operation)) {
      return answer(request);
    }
    const own = table.get(`GRAPHQL ${operation}`);
    const answered = typeof own === "function" ? await own(request) : own;
    // A `GRAPHQL <operation>` handler that answers nothing leaves it to the REST routes.
    if (answered !== undefined) {
      return answered;
    }
    return answerRecordQuery(request.body, restGet, () => [...table.keys()]);
  };
  const fetch = async (input: string | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(input);
    const method = init?.method ?? "GET";
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    const text = typeof init?.body === "string" ? init.body : undefined;
    const request: FakeRequest = {
      method,
      path: decodeURIComponent(url.pathname),
      query: url.searchParams,
      body: text === undefined ? undefined : JSON.parse(text),
      headers,
    };
    calls.push(request);
    const response = await route(request);
    const status = response.status ?? 200;
    const answer = new Response(
      status === 204 ? null : JSON.stringify(response.data ?? {}),
      { status, headers: { "content-type": "application/json", ...response.headers } },
    );
    // A constructed Response has an empty `url`; Octokit's paginate parses it.
    Object.defineProperty(answer, "url", { value: url.href });
    return answer;
  };
  const log: string[] = [];
  const waits: number[] = [];
  const client = withActor(
    buildOctokit(fakeToken, testClientOptions(fetch, waits), (line) => {
      log.push(line);
    }),
    fakeActor,
  );
  return {
    client,
    log,
    waits,
    calls,
    writes: () =>
      calls.filter(
        (call) =>
          !isReadRequest(call.method, call.path, call.body) && !isUsageWrite(call),
      ),
    routes: table,
  };
}

/** The route key of `GET /rate_limit`. */
export const rateLimitRoute = "GET /rate_limit";

/**
 * A `GET /rate_limit` answer: the REST (`core`) and GraphQL limits with the
 * `remaining` given (5000 by default), both resetting at `reset` (epoch seconds).
 */
export function rateLimitAnswer(
  remaining: { core?: number; graphql?: number } = {},
  reset = 1795874400,
): FakeResponse {
  const resource = (left: number) => ({
    limit: 5000,
    remaining: left,
    reset,
    used: 5000 - left,
  });
  return {
    data: {
      resources: {
        core: resource(remaining.core ?? 5000),
        graphql: resource(remaining.graphql ?? 5000),
      },
    },
  };
}

/** A limiter that runs every job at once, so tests do not wait between writes. */
const immediate = {
  key: () => ({
    schedule: (
      _options: unknown,
      run: (...args: unknown[]) => unknown,
      ...args: unknown[]
    ) => run(...args),
  }),
};

/**
 * Client options for tests: requests go to `fetch`, retry waits take no time (their
 * seconds go to `waits`), and writes are not spaced out.
 */
export function testClientOptions(fetch: FetchLike, waits: number[] = []): ClientOptions {
  return {
    request: { fetch },
    log: { debug() {}, info() {}, warn() {}, error() {} },
    throttle: {
      write: immediate,
      search: immediate,
      notifications: immediate,
    } as unknown as ClientOptions["throttle"],
    wait: (seconds) => {
      waits.push(seconds);
      return Promise.resolve();
    },
  };
}

/** A handler that fails like a dropped connection (no response). */
export function networkError(): Handler {
  return () => {
    throw new TypeError("fetch failed");
  };
}

/** A handler answering `status` with a GitHub-style message. */
export function failure(status: number, message = "Failure"): FakeResponse {
  return { status, data: { message } };
}

/**
 * A paginated list honoring `per_page` and `page`, with a `link` header to the next
 * page. With `key`, pages are wrapped as `{ total_count, [key]: items }`.
 */
export function paged(items: readonly unknown[], key?: string): Handler {
  return (request) => {
    const perPage = Number(request.query.get("per_page") ?? "30");
    const page = Number(request.query.get("page") ?? "1");
    const slice = items.slice((page - 1) * perPage, page * perPage);
    const headers: Record<string, string> = {};
    if (page * perPage < items.length) {
      const next = new URL(`https://api.github.com${request.path}`);
      request.query.forEach((value, name) => next.searchParams.set(name, value));
      next.searchParams.set("page", String(page + 1));
      headers.link = `<${next.href}>; rel="next"`;
    }
    const data = key ? { total_count: items.length, [key]: slice } : slice;
    return { data, headers };
  };
}

/** Answers from a list of handlers in turn; the last one repeats. */
export function sequence(...handlers: Route[]): Handler {
  let index = 0;
  return async (request) => {
    const route = handlers[Math.min(index, handlers.length - 1)];
    index += 1;
    return typeof route === "function" ? route(request) : route;
  };
}

/** Collects a promise's rejection, failing when it resolves. */
export async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("Expected a rejection");
}
