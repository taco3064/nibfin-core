// The MCP grants of one GitHub user, in the `NibfinQueue` object named
// `mcp-user:<user id>`, which only the entry reaches. A grant holds the client it was
// issued to, the SHA-256 of its live code or tokens and the user's GitHub tokens,
// encrypted (Proposal R2.12). It is deleted on sign-out, when GitHub's token cannot be
// refreshed and when the user revokes the App (R2.14). Expiry is checked when a record
// is touched, so no timer is needed (R1.15).
import type { DurableObjectStorage } from "cloudflare:workers";
import { readMcpConfig, type WorkerEnv } from "./config.ts";
import { userTokens, type UserTokens } from "./github-user.ts";
import type { GitHubDeps } from "./github.ts";
import { json, log, WorkerError } from "./http.ts";
import { challengeOf, open, randomText, seal, sha256Hex } from "./mcp-crypto.ts";
import { newGrantId, newToken, parseToken, type TokenKind } from "./mcp-token.ts";
import { counted } from "./subrequests.ts";

export const codeLifeMs = 10 * 60_000;
export const accessLifeMs = 60 * 60_000;
/** How long before its expiry a GitHub token is refreshed. */
const refreshAheadMs = 5 * 60_000;
/** The life of a grant whose GitHub tokens name no refresh expiry: GitHub's usual one. */
const defaultRefreshSeconds = 15_897_600;

/** The live code or token of a grant: its hash and the data key it unwraps. */
interface Live {
  hash: string;
  wrapped: string;
  expiresAt: number;
}

interface Grant {
  userId: number;
  clientId: string;
  redirectUri: string;
  resource: string;
  createdAt: number;
  /** When the GitHub refresh token, and so the grant, ends. */
  refreshExpiresAt: number;
  /** The client's PKCE challenge, until its code is used. */
  challenge?: string;
  code?: Live;
  access?: Live;
  refresh?: Omit<Live, "expiresAt">;
  /** The GitHub tokens, boxed under the grant's data key. */
  github: string;
  githubExpiresAt: number | null;
}

interface GitHubTokens {
  access: string;
  refresh?: string;
}

/** The body of `POST /mcp/grants`. */
export interface NewGrant {
  userId: number;
  clientId: string;
  redirectUri: string;
  resource: string;
  challenge: string;
  github: UserTokens;
}

/** The body of the other requests; each reads the fields it needs. */
export interface GrantRequest {
  token?: string;
  clientId?: string;
  redirectUri?: string;
  verifier?: string;
  resource?: string;
  /** The GitHub token GitHub just refused. */
  refused?: string;
}

const grantKeyOf = (id: string) => `grant:${id}`;

function invalidGrant(): WorkerError {
  const message = "The code or token is not valid";
  return new WorkerError(400, "invalid_grant", message);
}

function invalidToken(): WorkerError {
  return new WorkerError(401, "invalid_token", "The access token is not valid");
}

const ended = (grant: Grant, now: number) =>
  grant.refreshExpiresAt <= now ||
  (grant.code !== undefined && grant.code.expiresAt <= now);

export class Grants {
  private readonly storage: DurableObjectStorage;
  private readonly env: WorkerEnv;
  private readonly deps: GitHubDeps;
  private last: Promise<unknown> = Promise.resolve();

  constructor(storage: DurableObjectStorage, env: WorkerEnv, deps: GitHubDeps) {
    this.storage = storage;
    this.env = env;
    this.deps = deps;
  }

  /**
   * Runs one request after the other. Crypto and GitHub calls let other requests of the
   * object in, so without this a code could be used twice, a single-use GitHub refresh
   * token sent twice or a deleted grant written back.
   */
  private inTurn<T>(run: () => Promise<T>): Promise<T> {
    const next = this.last.then(run, run);
    this.last = next;
    return next;
  }

  async route(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);
    const body: unknown = await request.json();
    const asked = body as GrantRequest;
    switch (pathname) {
      case "/mcp/grants":
        return this.inTurn(() => this.create(body as NewGrant));
      case "/mcp/exchange":
        return this.inTurn(() => this.exchange(asked));
      case "/mcp/refresh":
        return this.inTurn(() => this.rotate(asked));
      case "/mcp/access":
        return this.inTurn(() => this.access(asked));
      case "/mcp/revoke":
        return this.inTurn(() => this.revoke(asked));
      case "/mcp/revoke-all":
        return this.inTurn(() => this.revokeAll());
      default:
        throw new WorkerError(404, "NOT_FOUND", "No such endpoint");
    }
  }

  private get secret(): string {
    return readMcpConfig(this.env).grantKey;
  }

  /** The keys of this user's grants whose life ended or whose code expired unused. */
  private async endedKeys(): Promise<string[]> {
    const grants = await this.storage.list<Grant>({ prefix: grantKeyOf("") });
    const now = this.deps.now();
    return [...grants].filter(([, grant]) => ended(grant, now)).map(([key]) => key);
  }

  /** Writes one grant and drops the user's ended ones; storage applies all or none. */
  private async write(id: string, grant: Grant): Promise<void> {
    const keys = await this.endedKeys();
    await Promise.all([
      ...keys.map((key) => this.storage.delete(key)),
      this.storage.put(grantKeyOf(id), grant),
    ]);
  }

  private async remove(id: string, reason: string): Promise<void> {
    await this.storage.delete(grantKeyOf(id));
    log("MCP_GRANT_DELETED", { reason });
  }

  /**
   * The grant whose live code or token of kind `kind` is `token`, with its id and the
   * data key the token unwraps; undefined for any other token and an ended grant.
   */
  private async find(token: string | undefined, kind: TokenKind) {
    // The entry passes only tokens of this kind; any other has another hash.
    const parsed = parseToken(token!)!;
    const grant = await this.storage.get<Grant>(grantKeyOf(parsed.grantId));
    const live = kind === "nbf_code"
      ? grant?.code
      : kind === "nbf_access" ? grant?.access : grant?.refresh;
    const now = this.deps.now();
    if (
      grant === undefined ||
      live === undefined ||
      live.hash !== await sha256Hex(token!) ||
      ended(grant, now)
    ) {
      return undefined;
    }
    const dataKey = await open<string>(this.secret, `wrap:${token}`, live.wrapped);
    return dataKey === undefined
      ? undefined
      : { id: parsed.grantId, grant, live, dataKey };
  }

  /** A new code or token and what its grant keeps of it. */
  private async issue(
    kind: TokenKind,
    userId: number,
    id: string,
    dataKey: string,
    expiresAt: number,
  ): Promise<{ token: string; live: Live }> {
    const token = newToken(kind, userId, id);
    const hash = await sha256Hex(token);
    const wrapped = await seal(this.secret, `wrap:${token}`, dataKey);
    return { token, live: { hash, wrapped, expiresAt } };
  }

  /** The grant's GitHub tokens and when they end, boxed under its data key. */
  private async boxed(tokens: UserTokens, dataKey: string) {
    const now = this.deps.now();
    const kept: GitHubTokens = {
      access: tokens.accessToken,
      refresh: tokens.refreshToken,
    };
    const life = tokens.refreshExpiresIn ?? defaultRefreshSeconds;
    return {
      github: await seal(dataKey, "github", kept),
      githubExpiresAt: tokens.expiresIn === undefined
        ? null
        : now + tokens.expiresIn * 1000,
      refreshExpiresAt: now + life * 1000,
    };
  }

  private async create(body: NewGrant): Promise<Response> {
    const { userId, clientId, redirectUri, resource, challenge, github } = body;
    const id = newGrantId();
    const dataKey = randomText();
    const now = this.deps.now();
    const expires = now + codeLifeMs;
    const { token, live } = await this.issue("nbf_code", userId, id, dataKey, expires);
    await this.write(id, {
      userId,
      clientId,
      redirectUri,
      resource,
      challenge,
      createdAt: now,
      code: live,
      ...await this.boxed(github, dataKey),
    });
    return json(200, { code: token });
  }

  /** Replaces whatever the grant had with a new access and refresh token. */
  private async tokens(id: string, grant: Grant, dataKey: string): Promise<Response> {
    const now = this.deps.now();
    const expiresAt = Math.min(now + accessLifeMs, grant.refreshExpiresAt);
    const { userId } = grant;
    const access = await this.issue("nbf_access", userId, id, dataKey, expiresAt);
    const refresh = await this.issue("nbf_refresh", userId, id, dataKey, expiresAt);
    const { hash, wrapped } = refresh.live;
    const kept = { ...grant, access: access.live, refresh: { hash, wrapped } };
    delete kept.code;
    delete kept.challenge;
    await this.write(id, kept);
    return json(200, {
      access_token: access.token,
      token_type: "Bearer",
      expires_in: Math.floor((expiresAt - now) / 1000),
      refresh_token: refresh.token,
      scope: "offline_access",
    });
  }

  private checkResource(grant: Grant, resource: string | undefined): void {
    if (resource !== undefined && resource !== grant.resource) {
      const message = "The grant is for another resource";
      throw new WorkerError(400, "invalid_target", message);
    }
  }

  private async exchange(body: GrantRequest): Promise<Response> {
    const found = await this.find(body.token, "nbf_code");
    if (
      found === undefined ||
      found.grant.clientId !== body.clientId ||
      found.grant.redirectUri !== body.redirectUri ||
      found.grant.challenge !== await challengeOf(body.verifier!)
    ) {
      throw invalidGrant();
    }
    this.checkResource(found.grant, body.resource);
    return this.tokens(found.id, found.grant, found.dataKey);
  }

  private async rotate(body: GrantRequest): Promise<Response> {
    const found = await this.find(body.token, "nbf_refresh");
    if (found === undefined || found.grant.clientId !== body.clientId) {
      throw invalidGrant();
    }
    this.checkResource(found.grant, body.resource);
    return this.tokens(found.id, found.grant, found.dataKey);
  }

  /**
   * The GitHub token of an access token's grant, refreshed first when it ends soon or
   * GitHub has refused it. A refresh that fails deletes the grant (R2.14).
   */
  private async access(body: GrantRequest): Promise<Response> {
    const found = await this.find(body.token, "nbf_access");
    const now = this.deps.now();
    if (
      found === undefined ||
      found.grant.access!.expiresAt <= now ||
      found.grant.resource !== body.resource
    ) {
      throw invalidToken();
    }
    const { id, grant, dataKey } = found;
    let tokens = (await open<GitHubTokens>(dataKey, "github", grant.github))!;
    // The refresh's attempts count against the limit of the invocation that asks.
    const count = { used: 0 };
    const expiring = grant.githubExpiresAt !== null &&
      grant.githubExpiresAt - refreshAheadMs <= now;
    if (expiring || body.refused === tokens.access) {
      const next = await this.refreshed(tokens.refresh, counted(this.deps, count));
      if (next === undefined) {
        await this.remove(id, "refresh_failed");
        throw invalidToken();
      }
      await this.write(id, { ...grant, ...await this.boxed(next, dataKey) });
      tokens = { access: next.accessToken };
    }
    return json(200, { githubToken: tokens.access, subrequests: count.used });
  }

  /** New GitHub tokens, or undefined when they cannot be had. */
  private async refreshed(
    token: string | undefined,
    deps: GitHubDeps,
  ): Promise<UserTokens | undefined> {
    if (token === undefined) {
      return undefined;
    }
    const { clientId, clientSecret } = readMcpConfig(this.env);
    // Whatever kept GitHub from issuing new tokens, the grant is of no further use.
    return userTokens(deps, {
      client_id: clientId,
      client_secret: clientSecret,
      grant_type: "refresh_token",
      refresh_token: token,
    }).catch(() => undefined);
  }

  /** Sign-out: either token of a grant deletes it; any other token changes nothing. */
  private async revoke({ token }: GrantRequest): Promise<Response> {
    const parsed = parseToken(token!);
    if (parsed !== undefined) {
      const grant = await this.storage.get<Grant>(grantKeyOf(parsed.grantId));
      const hash = await sha256Hex(token!);
      if (grant?.access?.hash === hash || grant?.refresh?.hash === hash) {
        await this.remove(parsed.grantId, "signed_out");
      }
    }
    return json(200, { state: "revoked" });
  }

  /** The user revoked the App: every grant goes. */
  private async revokeAll(): Promise<Response> {
    const grants = await this.storage.list({ prefix: grantKeyOf("") });
    await Promise.all([...grants.keys()].map((key) => this.storage.delete(key)));
    log("MCP_GRANT_DELETED", { reason: "app_revoked", grants: grants.size });
    return json(200, { state: "revoked" });
  }
}
