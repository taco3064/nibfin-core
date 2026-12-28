// The MCP server at `/mcp` (Streamable HTTP, one JSON message per POST, no session) and
// the root paths of its sign-in (`oauth.ts`). A request with no Authorization header is
// answered like a signed-in one, except that a call of any tool but the docs tools is
// challenged to sign in (Proposal R14.32). Signing in gives an access token the Worker
// issued; a user access token of the Nibfin App also serves, which GitHub is asked about
// for that request alone (`mcp-user-token.ts`, R14.27). A tool
// (`mcp-tools.ts`, `mcp-proposal-tools.ts`, `mcp-repo-tools.ts`, `mcp-view-tools.ts`,
// `mcp-delivered-tool.ts`, `mcp-quality-tools.ts`, `mcp-host-tools.ts`,
// `mcp-request.ts`, `mcp-answer.ts`, `mcp-pause.ts`, `mcp-usage-tools.ts`,
// `mcp-next-tool.ts`, `mcp-card-text-tool.ts`) then acts with that user's own GitHub
// token, so it can do no more than the user may (Proposal R14.1). The docs tools
// (`mcp-docs-tools.ts`) only read the public docs site and use no token or user, and
// `card_text` uses no token either: it only reads the in-chat view's public file. The
// in-chat view (`mcp-app.ts`) is a `ui://` resource the Worker takes from the file
// gh-nibfin publishes (R9.37). A deployment that names one user refuses every other
// user's token as an invalid one.
import {
  type Config,
  mcpAppUrlOf,
  readMcpConfig,
  servesUser,
  type WorkerEnv,
} from "./config.ts";
import type { GitHubDeps } from "./github.ts";
import { bearer, failure, json, WorkerError } from "./http.ts";
import { hasUserToken } from "./identify.ts";
import { answerTool } from "./mcp-answer.ts";
import { askGrants, GrantRefused, quotaOf } from "./mcp-ask.ts";
import { mcpAppMime, mcpAppUri, readMcpApp } from "./mcp-app.ts";
import { withCardText } from "./mcp-card-text.ts";
import { cardTextTool } from "./mcp-card-text-tool.ts";
import { deliveredTool } from "./mcp-delivered-tool.ts";
import { docsTools } from "./mcp-docs-tools.ts";
import { hostTools } from "./mcp-host-tools.ts";
import { instructions } from "./mcp-instructions.ts";
import { argumentsOf } from "./mcp-issue-tool.ts";
import { nextTool } from "./mcp-next-tool.ts";
import { pauseTool, resumeTool } from "./mcp-pause.ts";
import { parseToken } from "./mcp-token.ts";
import { proposalTools } from "./mcp-proposal-tools.ts";
import { qualityTools } from "./mcp-quality-tools.ts";
import { repoTools } from "./mcp-repo-tools.ts";
import { requestTool } from "./mcp-request.ts";
import { badArgument, tools as stationTools } from "./mcp-tools.ts";
import { appUserOf } from "./mcp-user-token.ts";
import { usageTools } from "./mcp-usage-tools.ts";
import { viewTools } from "./mcp-view-tools.ts";
import { type Context, oauthRoutes, resourceMetadataPath, resourceOf } from "./oauth.ts";
import { limits } from "./proposal/model.ts";
import { counted, type Subrequests } from "./subrequests.ts";

/** The protocol revisions answered, the latest first. */
const versions = ["2025-11-25", "2025-06-18", "2025-03-26"];
const maxMessage = 64 * 1024;
/**
 * The longest message of `import_proposal`, which must carry a Proposal of the largest
 * size. A client that escapes every non-ASCII character writes at most three characters
 * for a byte of it; the rest is for the message around it.
 */
const maxImportMessage = 3 * limits.exportBytes + maxMessage;
const tools = [
  ...stationTools,
  ...proposalTools,
  ...repoTools,
  ...docsTools,
  ...usageTools,
  ...viewTools,
  deliveredTool,
  cardTextTool,
  ...qualityTools,
  ...hostTools,
  requestTool,
  answerTool,
  pauseTool,
  resumeTool,
  nextTool,
];

interface Message {
  jsonrpc?: unknown;
  id?: string | number | null;
  method?: unknown;
  params?: {
    protocolVersion?: unknown;
    name?: unknown;
    arguments?: unknown;
    uri?: unknown;
  };
}

/** Whether the entry hands `pathname` to `mcpRoutes`. */
export function isMcpPath(pathname: string): boolean {
  return pathname === "/mcp" || oauthRoutes.some((route) => route.path === pathname);
}

export async function mcpRoutes(
  deps: GitHubDeps,
  env: WorkerEnv,
  app: Config,
  request: Request,
): Promise<Response> {
  const config = readMcpConfig(env);
  const url = new URL(request.url);
  const context: Context = { deps, env, app, config, request, url };
  if (url.pathname === "/mcp") {
    return serve(context);
  }
  const route = oauthRoutes.find((found) =>
    found.path === url.pathname && found.method === request.method);
  if (route === undefined) {
    throw new WorkerError(405, "METHOD_NOT_ALLOWED", "Not a method of this endpoint");
  }
  try {
    return await route.run(context);
  } catch (error) {
    return route.error(error);
  }
}

/** The challenge that tells a client where to learn how to sign in (RFC 9728). */
function unauthorized(url: URL, sent: boolean): Response {
  const metadata = `${url.origin}${resourceMetadataPath}/mcp`;
  const error = sent ? `error="invalid_token", ` : "";
  return json(
    401,
    {
      // A request that sent no token has none to call invalid (RFC 6750 section 3.1).
      error: sent ? "invalid_token" : undefined,
      error_description: "Sign in to use Nibfin",
    },
    { "www-authenticate": `Bearer ${error}resource_metadata="${metadata}"` },
  );
}

const rpcError = (
  id: Message["id"],
  code: number,
  message: string,
  status = 200,
  data?: object,
) => json(status, { jsonrpc: "2.0", id: id ?? null, error: { code, message, data } });

const result = (id: Message["id"], value: object) =>
  json(200, { jsonrpc: "2.0", id, result: value });

/** Whether a message of `length` characters is short enough for what it asks. */
function fits({ method, params }: Message, length: number): boolean {
  return length <= maxMessage ||
    (method === "tools/call" && params?.name === "import_proposal");
}

function parse(body: string): Message | undefined {
  try {
    const value: unknown =
      body.length > maxImportMessage ? undefined : JSON.parse(body);
    return typeof value === "object" && value !== null && !Array.isArray(value) &&
        fits(value, body.length)
      ? value
      : undefined;
  } catch {
    return undefined;
  }
}

async function serve(context: Context): Promise<Response> {
  const { request, url } = context;
  const origin = request.headers.get("origin");
  if (origin !== null && origin !== url.origin) {
    return json(403, { code: "ORIGIN_NOT_ALLOWED", message: "Another origin" });
  }
  if (request.method !== "POST") {
    const body = { code: "METHOD_NOT_ALLOWED", message: "POST an MCP message" };
    return json(405, body, { allow: "POST" });
  }
  // Only a request with no Authorization header at all is anonymous: one with a header
  // that holds no usable token is refused before its body is read.
  const anonymous = !request.headers.has("authorization");
  const token = bearer(request);
  const parsed = parseToken(token ?? "");
  const grant = parsed?.kind === "nbf_access" ? parsed : undefined;
  if (
    !anonymous &&
    (token === undefined || (grant === undefined && !hasUserToken(request)))
  ) {
    return unauthorized(url, token !== undefined);
  }
  // An access token names its user, so another one's is refused before anything is asked.
  if (grant !== undefined && !servesUser(context.env, grant.userId)) {
    return unauthorized(url, true);
  }
  const text = await request.text();
  const message = parse(text);
  const oversized = text.length > maxMessage;
  const received = { message, oversized };
  // The subrequests of this request, which `init` keeps within Cloudflare's limit.
  const count = { used: 0 };
  try {
    // Past the check above, there is no token only when there is no header.
    if (token === undefined) {
      return await answer(context, received, count);
    }
    return grant === undefined
      ? await answerUserToken(context, received, count, token)
      : await answerGrant(context, received, count, grant.userId, token);
  } catch (error) {
    if (
      (error instanceof GrantRefused && error.status === 401) ||
      // GitHub's check refused a user access token sent as the Bearer.
      (error instanceof WorkerError && error.code === "USER_TOKEN_INVALID")
    ) {
      return unauthorized(url, true);
    }
    const quota = await quotaOf(error);
    if (quota !== undefined) {
      const id = message?.id;
      return rpcError(id, -32603, quota.message, id === undefined ? 503 : 200, {
        code: "CLOUDFLARE_QUOTA_EXCEEDED",
        reset_at: quota.reset_at,
      });
    }
    return error instanceof GrantRefused ? error.response : failure(error);
  }
}

interface Received {
  message: Message | undefined;
  oversized: boolean;
}

/** Answers with the GitHub token of the grant whose access token `token` is. */
async function answerGrant(
  context: Context,
  received: Received,
  count: Subrequests,
  userId: number,
  token: string,
): Promise<Response> {
  /** The user's GitHub token, from their object, which checks the access token. */
  const githubToken = async (refused?: string) => {
    const answer = await askGrants(context.env, userId, "access", {
      token,
      resource: resourceOf(context.url),
      refused,
    });
    const found = await answer.json() as { githubToken: string; subrequests: number };
    count.used += 1 + found.subrequests;
    return found.githubToken;
  };
  const signOut = () => askGrants(context.env, userId, "revoke", { token });
  const github = await githubToken();
  const caller = { userId, github, refresh: githubToken, signOut };
  return answer(context, received, count, caller);
}

/**
 * Answers with a user access token of the Nibfin App itself. Nothing is kept, so a
 * token a tool finds refused is neither refreshed nor signed out (Proposal R14.27).
 */
async function answerUserToken(
  context: Context,
  received: Received,
  count: Subrequests,
  token: string,
): Promise<Response> {
  const user = await appUserOf(counted(context.deps, count), context.config, token);
  if (!servesUser(context.env, user.id)) {
    throw new WorkerError(401, "USER_TOKEN_INVALID", "This user is not served here");
  }
  const refresh = () => Promise.reject(
    new WorkerError(401, "USER_TOKEN_INVALID", "GitHub did not accept the token"));
  const signOut = () => Promise.resolve();
  const caller = { userId: user.id, github: token, refresh, signOut };
  return answer(context, received, count, caller);
}

/** The signed-in user a message is answered for. */
interface Caller {
  userId: number;
  /** The user's GitHub token. */
  github: string;
  refresh: (refused: string) => Promise<string>;
  signOut: () => Promise<unknown>;
}

async function answer(
  context: Context,
  { message, oversized }: Received,
  count: Subrequests,
  caller?: Caller,
): Promise<Response> {
  const version = context.request.headers.get("mcp-protocol-version");
  if (version !== null && !versions.includes(version)) {
    return rpcError(message?.id, -32600, "Unsupported protocol version", 400);
  }
  if (message === undefined) {
    const reason = oversized
      ? "The body is larger than the 64 KiB limit of one JSON-RPC message " +
        "(import_proposal takes a larger one)"
      : "The body is not one JSON-RPC message";
    return rpcError(null, -32700, reason, 400);
  }
  const { id, method, params } = message;
  // A notification and a client's response need no answer.
  if (id === undefined || method === undefined) {
    return new Response(null, { status: 202 });
  }
  // The docs tool called, if the message calls one.
  const docs = method === "tools/call"
    ? docsTools.find(({ definition }) => definition.name === params?.name)
    : undefined;
  // Without a sign-in only a tool call needs an account, so a new method that needs one
  // must be refused here. Decided before dispatch, so nothing runs for a refused call.
  if (caller === undefined && method === "tools/call" && docs === undefined) {
    return unauthorized(context.url, false);
  }
  switch (method) {
    case "initialize": {
      const asked = params?.protocolVersion;
      return result(id, {
        protocolVersion: versions.find((known) => known === asked) ?? versions[0],
        capabilities: { tools: {}, resources: {} },
        serverInfo: { name: "nibfin", version: "1.0.0" },
        instructions,
      });
    }
    case "ping":
      return result(id, {});
    case "tools/list": {
      // The tools that open a card link to the in-chat view only while it can be served.
      const view = await readMcpApp(context.deps, context.env, count);
      const views = new Set(
        [...viewTools, deliveredTool].map((tool) => tool.definition.name));
      const link = { _meta: { ui: { resourceUri: mcpAppUri } } };
      return result(id, {
        tools: tools.map(({ definition }) => {
          // Some clients read a tool's title only from its annotations. The copy
          // leaves the annotations constants that tools share unchanged.
          const listed = {
            ...definition,
            annotations: { ...definition.annotations, title: definition.title },
          };
          return view.html !== undefined && views.has(listed.name)
            ? { ...withCardText(listed, view.strings), ...link }
            : listed;
        }),
      });
    }
    case "resources/list":
      return result(id, {
        resources: mcpAppUrlOf(context.env) === undefined
          ? []
          : [{
              uri: mcpAppUri,
              name: "nibfin_dashboard",
              description: "The Nibfin Dashboard view for the view tools",
              mimeType: mcpAppMime,
            }],
      });
    case "resources/templates/list":
      return result(id, { resourceTemplates: [] });
    case "resources/read": {
      if (params?.uri !== mcpAppUri) {
        return rpcError(id, -32002, "Resource not found");
      }
      const read = await readMcpApp(context.deps, context.env, count);
      if (read.refused !== undefined) {
        return rpcError(id, -32002, "Resource not found", 200, read.refused);
      }
      return result(id, {
        contents: [{
          uri: mcpAppUri,
          mimeType: mcpAppMime,
          text: read.html,
          // No outside domain: the view reaches only its host.
          _meta: { ui: { csp: { connectDomains: [], resourceDomains: [] } } },
        }],
      });
    }
    case "tools/call":
      break;
    default:
      return rpcError(id, -32601, "Method not found");
  }
  const tool = tools.find(({ definition }) => definition.name === params?.name);
  if (tool === undefined) {
    return rpcError(id, -32602, "Unknown tool");
  }
  const args = params?.arguments ?? {};
  // An Issue tool reads its arguments itself and answers a failed tool for a bad one.
  const bad = "checksArguments" in tool
    ? undefined
    : badArgument(tool.definition.inputSchema, args) ?? tool.check?.(args);
  if (bad !== undefined) {
    return rpcError(id, -32602, `Invalid argument: ${bad}`);
  }
  const { deps, env, app, url } = context;
  const docsContext = { deps, env, app, origin: url.origin, count };
  const run = async (): Promise<object> => {
    if (docs !== undefined) {
      return docs.run(docsContext, caller?.github, args);
    }
    // Without a caller only a docs tool gets past the sign-in check above.
    const { userId, github, refresh } = caller!;
    const toolContext = { ...docsContext, userId, started: deps.now() };
    const runWith = async (token: string) => "checksArguments" in tool
      ? tool.run(toolContext, token, argumentsOf(args))
      : tool.run(toolContext, token, args);
    try {
      return await runWith(github);
    } catch (error) {
      if (!refused(error)) {
        throw error;
      }
      return runWith(await refresh(github));
    }
  };
  const refused = (error: unknown) =>
    error instanceof WorkerError && error.code === "USER_TOKEN_INVALID";
  try {
    return result(id, await run());
  } catch (error) {
    // Still refused after a refresh, or with no refresh to try: the token is of no use,
    // so the user signs in anew.
    if (refused(error)) {
      await caller!.signOut();
      return unauthorized(context.url, true);
    }
    if (error instanceof WorkerError) {
      return result(id, toolRefusal(error));
    }
    throw error;
  }
}

/** A refusal as a tool result: its code and message, and one line for each reason. */
function toolRefusal({ code, message, details }: WorkerError): object {
  const reasons = Array.isArray(details?.reasons) ? details.reasons as string[] : [];
  const text = [`${code}: ${message}`, ...reasons].join("\n");
  return {
    content: [{ type: "text", text }],
    structuredContent: { code, message, ...details },
    isError: true,
  };
}
