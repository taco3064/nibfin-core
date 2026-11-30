import { throttling, type ThrottlingOptions } from "@octokit/plugin-throttling";
import { Octokit } from "@octokit/rest";
import { read } from "./errors.ts";
import { installReadCache } from "./read-cache.ts";
import { installReadRetries, type LogLine, realWait, type Wait } from "./retry.ts";

export { type LogLine, type Wait } from "./retry.ts";

/** The GitHub account Nibfin acts as: the owner of the token (`GET /user`). */
export interface Actor {
  id: number;
  login: string;
}

/** `@octokit/rest` with the official throttling plugin. */
const NibfinOctokit = Octokit.plugin(throttling);

/** What `buildOctokit` returns. */
export type NibfinOctokit = InstanceType<typeof NibfinOctokit>;

/** What the modules of `src/github` need from Octokit. */
export type GitHubClient = Pick<Octokit, "request" | "paginate">;

/**
 * Where the CD of a merge is read from under the Worker route, which has no Nibfin
 * push workflow (Proposal R3.35): `seenCommit` is the commit whose push woke this job,
 * so its push runs are known even when there are none. Absent under the Actions route.
 */
export interface CdSource {
  kind: "worker";
  seenCommit?: string;
}

/**
 * A client that also knows the account it writes as. `ownAuthors` are the accounts
 * whose marked comments count as Nibfin's own: the actor when absent, and for a
 * user-owned Nibfin App also its owner (Proposal R4.61). `cd` is the Worker-route CD
 * source (see `CdSource`).
 */
export type ActingClient = GitHubClient & {
  readonly actor: Actor;
  readonly ownAuthors?: readonly number[];
  readonly cd?: CdSource;
};

/** The CD source a client carries, if any. */
export function cdSourceOf(client: GitHubClient): CdSource | undefined {
  return (client as { cd?: CdSource }).cd;
}

type LimitHandlers = "onRateLimit" | "onSecondaryRateLimit";

/**
 * Octokit options a caller may add (tests pass their own `request.fetch`). `throttle`
 * is merged with Nibfin's own settings; the rate-limit handlers stay. `wait` replaces
 * the wait before a retry (tests make it instant).
 */
export type ClientOptions = Omit<
  NonNullable<ConstructorParameters<typeof Octokit>[0]>,
  "auth" | "throttle"
> & {
  throttle?: Omit<Partial<ThrottlingOptions>, LimitHandlers>;
  wait?: Wait;
};

const noLog: LogLine = () => {};

/** The throttling plugin never retries by itself: every retry is Nibfin's (R4.37). */
const noPluginRetry = () => false;

/**
 * An Octokit instance authenticated with `token` (none: the caller sets the
 * `authorization` header itself, as `connectBot` does), without the account it writes as
 * (`withActor` adds it). The token is used only here; Octokit sends it as the
 * `authorization` header and redacts it from request errors.
 *
 * Retries (Proposal R4.37–R4.39): a read (GET, GraphQL query) that fails with any
 * error, including a GraphQL `errors` answer, is retried up to `maxRetries` times,
 * except a 404 sent with `request: { absent404: true }`; writes are retried by
 * `write()` after a pre-read. A read whose answer arrived but is incomplete (a missing
 * node or count) is retried at call level by `retryIncomplete`, with fresh reads.
 * Each retry waits `retryDelay` (a rate limit the time GitHub states) and is logged
 * with `log`. The throttling plugin only spaces writes and reports GraphQL rate
 * limits. Reads are kept per Job (`freshReads`).
 */
export function buildOctokit(
  token: string | undefined,
  options: ClientOptions,
  log: LogLine,
): NibfinOctokit {
  const { wait = realWait, ...octokitOptions } = options;
  const octokit = new NibfinOctokit({
    userAgent: "nibfin-core",
    ...octokitOptions,
    ...(token === undefined ? {} : { auth: token }),
    throttle: {
      ...octokitOptions.throttle,
      onRateLimit: noPluginRetry,
      onSecondaryRateLimit: noPluginRetry,
    } as ThrottlingOptions,
  });
  // Installed first, so it runs inside the read cache: one retry loop per sent read.
  installReadRetries(octokit, log, wait);
  installReadCache(octokit, { log, wait });
  return octokit;
}

/** `octokit` carrying a frozen copy of `actor`, the account it writes as. */
export function withActor(
  octokit: NibfinOctokit,
  actor: Actor,
): NibfinOctokit & ActingClient {
  return Object.assign(octokit, {
    actor: Object.freeze({ id: actor.id, login: actor.login }),
  });
}

/** The account a token belongs to, read with `GET /user` (#674). */
export async function readActor(client: GitHubClient): Promise<Actor> {
  const { data } = await read("read the token's user", () => client.request("GET /user"));
  return { id: Number(data.id), login: data.login };
}

/**
 * A client for `token` that writes as the token's own account, read once with
 * `GET /user` through the same instance; valid for a user's gh login token, not for
 * `GITHUB_TOKEN`.
 */
export async function connectClient(
  token: string,
  options: ClientOptions = {},
  log: LogLine = noLog,
): Promise<NibfinOctokit & ActingClient> {
  const octokit = buildOctokit(token, options, log);
  return withActor(octokit, await readActor(octokit));
}

/** The account `login`, read with `GET /users/{login}`. */
export async function readUser(client: GitHubClient, login: string): Promise<Actor> {
  const { data } = await read(`read the user ${login}`, () =>
    client.request("GET /users/{username}", { username: login }),
  );
  return { id: Number(data.id), login: data.login };
}

/**
 * A client for `token` that writes as the account `login`, read once with
 * `GET /users/{login}` through the same instance. For a token whose account
 * `GET /user` cannot read, such as a job's `GITHUB_TOKEN`, which writes as
 * `github-actions[bot]`.
 */
export async function connectAs(
  token: string,
  login: string,
  options: ClientOptions = {},
  log: LogLine = noLog,
): Promise<NibfinOctokit & ActingClient> {
  const octokit = buildOctokit(token, options, log);
  return withActor(octokit, await readUser(octokit, login));
}

/** The token a Worker-route client sends, renewed by its source when due. */
export interface CurrentToken {
  current(): Promise<string>;
}

/** What `connectBot` needs: the App bot from the job's token answer (R4.60). */
export interface BotIdentity {
  bot: Actor;
  /** The commit whose push woke the job, from its `commit:<sha>` reason. */
  seenCommit?: string;
}

/**
 * A client for the Worker route that writes as the Nibfin App bot `bot` (Proposal
 * R4.34, R4.60) with the job's installation token: each request takes its
 * `authorization` from `tokens.current()`, so a token near its expiry is renewed
 * first; Octokit redacts the header from request errors. It reads the App once with
 * `GET /apps/{slug}` (an installation token cannot call `GET /user` or `GET /app`);
 * for an App owned by a user account, that owner's marked comments also count as
 * Nibfin's own (R4.61). The client carries the Worker-route CD source.
 */
export async function connectBot(
  tokens: CurrentToken,
  identity: BotIdentity,
  options: ClientOptions = {},
  log: LogLine = noLog,
): Promise<NibfinOctokit & ActingClient> {
  const octokit = buildOctokit(undefined, options, log);
  octokit.hook.before("request", async (request) => {
    request.headers.authorization = `token ${await tokens.current()}`;
  });
  const { bot } = identity;
  const slug = bot.login.replace(/\[bot\]$/, "");
  const { data } = await read(`read the App ${slug}`, () =>
    octokit.request("GET /apps/{app_slug}", { app_slug: slug }),
  );
  const owner = data?.owner as { id?: unknown; type?: unknown } | null | undefined;
  const ownerId = owner?.type === "User" && typeof owner.id === "number"
    ? [owner.id]
    : [];
  const acting = withActor(octokit, bot);
  return Object.assign(acting, {
    ownAuthors: Object.freeze([bot.id, ...ownerId]),
    cd: Object.freeze({
      kind: "worker" as const,
      ...(identity.seenCommit === undefined ? {} : { seenCommit: identity.seenCommit }),
    }),
  });
}
