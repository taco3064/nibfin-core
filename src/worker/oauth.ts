// The Worker as the OAuth authorization server of MCP clients (Proposal R14.1): the
// discovery documents, registration, authorization with its consent page, the callback
// of the Nibfin App's user authorization, the token endpoint and revocation, which is
// sign-out. Nothing is stored before the user has signed in with GitHub: what an
// authorization needs on the way travels sealed in the form and in `state`.
import { type Config, type McpConfig, servesUser, type WorkerEnv } from "./config.ts";
import { userOf, userTokens } from "./github-user.ts";
import type { GitHubDeps } from "./github.ts";
import { failure, json, WorkerError } from "./http.ts";
import { askGrants, GrantRefused, quotaOf } from "./mcp-ask.ts";
import { challengeOf, open, randomText, seal, sha256Hex } from "./mcp-crypto.ts";
import { parseToken, type TokenKind } from "./mcp-token.ts";
import { clientOf, redirectAllowed, register } from "./oauth-client.ts";
import { consentPage, errorPage } from "./oauth-pages.ts";

/** How long a consent page and a sign-in at GitHub stay usable. */
const flowLifeMs = 10 * 60_000;
const cookieName = "__Host-nibfin-oauth";
const maxForm = 32 * 1024;

export interface Context {
  deps: GitHubDeps;
  env: WorkerEnv;
  /** The App's settings, which the entry has read. */
  app: Config;
  config: McpConfig;
  request: Request;
  url: URL;
}

/** What the client asked for, carried through the consent page and GitHub. */
interface Authorization {
  clientId: string;
  redirectUri: string;
  state: string | null;
  challenge: string;
  expiresAt: number;
}

export const resourceOf = (url: URL) => `${url.origin}/mcp`;

export const resourceMetadataPath = "/.well-known/oauth-protected-resource";

function resourceMetadata({ url }: Context): Response {
  return json(200, {
    resource: resourceOf(url),
    authorization_servers: [url.origin],
    bearer_methods_supported: ["header"],
    scopes_supported: ["offline_access"],
  });
}

function serverMetadata({ url }: Context): Response {
  const at = (path: string) => `${url.origin}${path}`;
  return json(200, {
    issuer: url.origin,
    authorization_endpoint: at("/oauth/authorize"),
    token_endpoint: at("/oauth/token"),
    registration_endpoint: at("/oauth/register"),
    revocation_endpoint: at("/oauth/revoke"),
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    revocation_endpoint_auth_methods_supported: ["none"],
    scopes_supported: ["offline_access"],
    client_id_metadata_document_supported: true,
    authorization_response_iss_parameter_supported: true,
  });
}

async function text(request: Request, max: number): Promise<string> {
  const body = await request.text();
  if (body.length > max) {
    throw new WorkerError(400, "invalid_request", "The body is too large");
  }
  return body;
}

const form = async (request: Request) =>
  new URLSearchParams(await text(request, maxForm));

/** A redirect to the client with `fields`, its `state` and this issuer (RFC 9207). */
function toClient(
  url: URL,
  { redirectUri, state }: Pick<Authorization, "redirectUri" | "state">,
  fields: Record<string, string>,
  headers: Record<string, string> = {},
): Response {
  const target = new URL(redirectUri);
  for (const [name, value] of Object.entries(fields)) {
    target.searchParams.set(name, value);
  }
  if (state !== null) {
    target.searchParams.set("state", state);
  }
  target.searchParams.set("iss", url.origin);
  return redirect(target.href, headers);
}

function redirect(location: string, headers: Record<string, string> = {}): Response {
  return new Response(null, {
    status: 302,
    headers: { location, "cache-control": "no-store", ...headers },
  });
}

/** `GET /oauth/authorize`: checks the request and asks the user's consent. */
async function authorize({ deps, config, url }: Context): Promise<Response> {
  const asked = url.searchParams;
  const client = await clientOf(deps, config.grantKey, asked.get("client_id") ?? "");
  const redirectUri = asked.get("redirect_uri") ?? "";
  // Without a known client and one of its redirects there is nowhere to answer to.
  if (client === undefined || !redirectAllowed(client, redirectUri)) {
    return errorPage(400, "The client or its redirect URI is not one Nibfin accepts.");
  }
  const back = { redirectUri, state: asked.get("state") };
  const challenge = asked.get("code_challenge") ?? "";
  const resource = asked.get("resource");
  if (asked.get("response_type") !== "code") {
    return toClient(url, back, { error: "unsupported_response_type" });
  }
  if (
    !/^[\w-]{43}$/.test(challenge) ||
    asked.get("code_challenge_method") !== "S256"
  ) {
    return toClient(url, back, { error: "invalid_request" });
  }
  if (resource !== null && resource !== resourceOf(url)) {
    return toClient(url, back, { error: "invalid_target" });
  }
  const authorization: Authorization = {
    clientId: client.id,
    ...back,
    challenge,
    expiresAt: deps.now() + flowLifeMs,
  };
  const sealed = await seal(config.grantKey, "consent", authorization);
  return consentPage(client, redirectUri, sealed);
}

/**
 * `POST /oauth/authorize`: the user allowed it. A cookie binds the sign-in to this
 * browser before it leaves for GitHub, so a link to the callback is useless elsewhere.
 */
async function consent(context: Context): Promise<Response> {
  const { deps, config, request, url } = context;
  const sameOrigin = request.headers.get("sec-fetch-site") === "same-origin" ||
    request.headers.get("origin") === url.origin;
  if (!sameOrigin) {
    return errorPage(403, "The consent form was not sent from Nibfin.");
  }
  const box = (await form(request)).get("request") ?? "";
  const asked = await open<Authorization>(config.grantKey, "consent", box);
  if (asked === undefined || asked.expiresAt <= deps.now()) {
    return errorPage(400, "This sign-in expired. Start it again from your client.");
  }
  const nonce = randomText();
  const verifier = randomText();
  const state = await seal(config.grantKey, "state", {
    ...asked,
    verifier,
    nonce: await sha256Hex(nonce),
    expiresAt: deps.now() + flowLifeMs,
  });
  const github = new URL("https://github.com/login/oauth/authorize");
  github.search = new URLSearchParams({
    client_id: config.clientId,
    redirect_uri: `${url.origin}/oauth/callback`,
    state,
    code_challenge: await challengeOf(verifier),
    code_challenge_method: "S256",
  }).toString();
  const cookie = `${cookieName}=${nonce}; Secure; HttpOnly; SameSite=Lax; Path=/; ` +
    `Max-Age=${flowLifeMs / 1000}`;
  return redirect(github.href, { "set-cookie": cookie });
}

function cookieOf(request: Request): string {
  const found = (request.headers.get("cookie") ?? "").split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${cookieName}=`));
  return found?.slice(cookieName.length + 1) ?? "";
}

/**
 * `GET /oauth/callback`: GitHub sent the user back. Their grant goes to their own
 * object, and the client gets a one-time code for it.
 */
async function callback(context: Context): Promise<Response> {
  const { deps, env, config, request, url } = context;
  const asked = await open<Authorization & { verifier: string; nonce: string }>(
    config.grantKey, "state", url.searchParams.get("state") ?? "");
  if (
    asked === undefined ||
    asked.expiresAt <= deps.now() ||
    asked.nonce !== await sha256Hex(cookieOf(request))
  ) {
    return errorPage(400, "This sign-in expired or began in another browser. Start " +
      "it again from your client.");
  }
  const clear = {
    "set-cookie": `${cookieName}=; Secure; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`,
  };
  const refused = url.searchParams.get("error");
  if (refused !== null) {
    return toClient(url, asked, { error: refused }, clear);
  }
  const github = await userTokens(deps, {
    client_id: config.clientId,
    client_secret: config.clientSecret,
    code: url.searchParams.get("code") ?? "",
    redirect_uri: `${url.origin}/oauth/callback`,
    code_verifier: asked.verifier,
  });
  const user = await userOf(deps, github.accessToken);
  // A user the deployment does not serve gets no grant, and their tokens are dropped.
  if (!servesUser(env, user.id)) {
    return toClient(url, asked, { error: "access_denied" }, clear);
  }
  const answer = await askGrants(env, user.id, "grants", {
    userId: user.id,
    clientId: asked.clientId,
    redirectUri: asked.redirectUri,
    resource: resourceOf(url),
    challenge: asked.challenge,
    github,
  });
  const { code } = await answer.json() as { code: string };
  return toClient(url, asked, { code }, clear);
}

/**
 * The user whose object holds `token`, when it is one of `kinds` and the deployment
 * serves that user.
 */
function ownerOf(
  env: WorkerEnv,
  token: string,
  ...kinds: TokenKind[]
): number | undefined {
  const parsed = parseToken(token);
  return parsed !== undefined && kinds.includes(parsed.kind) &&
      servesUser(env, parsed.userId)
    ? parsed.userId
    : undefined;
}

/** `POST /oauth/token`: a code or a refresh token for new tokens. */
async function token({ env, request }: Context): Promise<Response> {
  const asked = await form(request);
  const type = asked.get("grant_type");
  if (type !== "authorization_code" && type !== "refresh_token") {
    const message = "Use authorization_code or refresh_token";
    throw new WorkerError(400, "unsupported_grant_type", message);
  }
  const code = type === "authorization_code";
  const given = asked.get(code ? "code" : "refresh_token");
  const needed = code ? ["code_verifier", "redirect_uri"] : [];
  if (given === null || ["client_id", ...needed].some((name) => !asked.has(name))) {
    throw new WorkerError(400, "invalid_request", "A parameter is missing");
  }
  const userId = ownerOf(env, given, code ? "nbf_code" : "nbf_refresh");
  if (userId === undefined) {
    throw new WorkerError(400, "invalid_grant", "The code or token is not valid");
  }
  return askGrants(env, userId, code ? "exchange" : "refresh", {
    token: given,
    clientId: asked.get("client_id"),
    redirectUri: asked.get("redirect_uri") ?? undefined,
    verifier: asked.get("code_verifier") ?? undefined,
    resource: asked.get("resource") ?? undefined,
  });
}

/** `POST /oauth/revoke` (RFC 7009): sign-out. An unknown token is answered alike. */
async function revoke({ env, request }: Context): Promise<Response> {
  const given = (await form(request)).get("token");
  if (given === null) {
    throw new WorkerError(400, "invalid_request", "token is missing");
  }
  const userId = ownerOf(env, given, "nbf_access", "nbf_refresh");
  if (userId !== undefined) {
    await askGrants(env, userId, "revoke", { token: given });
  }
  return json(200, {});
}

async function registration({ config, request }: Context): Promise<Response> {
  const body = await text(request, maxForm);
  return json(201, await register(config.grantKey, body));
}

/** An error of an endpoint a client calls, in the OAuth form (RFC 6749 section 5.2). */
async function clientError(error: unknown): Promise<Response> {
  const quota = await quotaOf(error);
  if (quota !== undefined) {
    return json(
      503,
      { error: "temporarily_unavailable", error_description: quota.message },
      { "retry-after": quota.retryAfter },
    );
  }
  if (
    (error instanceof WorkerError || error instanceof GrantRefused) &&
    error.status === 400
  ) {
    return json(400, { error: error.code, error_description: error.message });
  }
  return error instanceof GrantRefused ? error.response : failure(error);
}

/** An error of a page the user's browser shows. */
async function browserError(error: unknown): Promise<Response> {
  const quota = await quotaOf(error);
  if (quota !== undefined) {
    return errorPage(503, quota.message, { "retry-after": quota.retryAfter });
  }
  const response = error instanceof GrantRefused ? error.response : failure(error);
  const { message } = await response.json() as { message: string };
  return errorPage(response.status, message);
}

interface Route {
  method: string;
  path: string;
  run: (context: Context) => Response | Promise<Response>;
  error: (error: unknown) => Promise<Response>;
}

const discovery = (path: string, run: Route["run"]): Route =>
  ({ method: "GET", path, run, error: clientError });
const endpoint = (path: string, run: Route["run"]): Route =>
  ({ method: "POST", path, run, error: clientError });

export const oauthRoutes: readonly Route[] = [
  discovery(resourceMetadataPath, resourceMetadata),
  discovery(`${resourceMetadataPath}/mcp`, resourceMetadata),
  discovery("/.well-known/oauth-authorization-server", serverMetadata),
  endpoint("/oauth/register", registration),
  endpoint("/oauth/token", token),
  endpoint("/oauth/revoke", revoke),
  { method: "GET", path: "/oauth/authorize", run: authorize, error: browserError },
  { method: "POST", path: "/oauth/authorize", run: consent, error: browserError },
  { method: "GET", path: "/oauth/callback", run: callback, error: browserError },
];
