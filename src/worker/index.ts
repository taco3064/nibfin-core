// The Nibfin Worker's entry. One deployment serves many installations of the shared
// App, and each installation has its own `NibfinQueue` object, so no request for one
// reads another's rows (Proposal R2.13). The entry checks webhook signatures (R4.54)
// with the secret only it holds, sends a reader of its root to the website, answers
// `/live`, which it keeps out of search engines, a user's `/installations`,
// `/installed` and `/exclusion` and the Owner's `/usage` itself, serves `/mcp` with its
// sign-in paths (`mcp.ts`) and hands every other request to the object of the
// installation it names, with the count of its subrequests so far, which `init` keeps
// within the limit. A deployment that names one user serves only the MCP paths and
// `GET /live`, and answers 404 to the rest before asking any object.
import {
  liveInstallationOf,
  onlyUserOf,
  readConfig,
  type WorkerEnv,
} from "./config.ts";
import { exclusionAnswer, exclusionRead } from "./exclusion.ts";
import { realDeps } from "./github.ts";
import { failure, json, log, WorkerError } from "./http.ts";
import { forwardBounded } from "./bounded-forward.ts";
import { queueOf } from "./installation-object.ts";
import { installed } from "./installed.ts";
import { askGrants, GrantRefused } from "./mcp-ask.ts";
import { isMcpPath, mcpRoutes } from "./mcp.ts";
import { myInstallations } from "./my-installations.ts";
import { installationPath, notFound } from "./routes.ts";
import { verifySignature } from "./signature.ts";
import { usedHeader } from "./subrequests.ts";
import { usageRead } from "./usage-read.ts";
import { usageObject } from "./usage-store.ts";

export { NibfinQueue } from "./object.ts";

/**
 * The website page that explains Nibfin MCP, where a browser opening the Worker's root
 * is sent (Proposal R2.17). It is fixed: nothing of the request goes into it.
 */
const rootTarget = "https://nibfin.com/mcp/";

/**
 * The commit this bundle was built from, or null for a bundle built without one; the
 * `typeof` check keeps the missing global from throwing a ReferenceError.
 */
function bundleBuild(): string | null {
  return typeof NIBFIN_BUILD === "string" ? NIBFIN_BUILD : null;
}

/** The App installation a delivery is about (`installation.id`), if it names one. */
function installationOfPayload(payload: unknown): number | undefined {
  const id = (payload as { installation?: { id?: unknown } } | null)?.installation?.id;
  return Number.isSafeInteger(id) && (id as number) > 0 ? (id as number) : undefined;
}

/** The user a delivery says has revoked their authorization of the App. */
function revokingUser(event: string, payload: unknown): number | undefined {
  const { action, sender } = (payload ?? {}) as
    { action?: unknown; sender?: { id?: unknown } };
  const id = sender?.id;
  return event === "github_app_authorization" && action === "revoked" &&
    Number.isSafeInteger(id) && (id as number) > 0
    ? (id as number)
    : undefined;
}

/** Deletes every MCP grant of a user who revoked the App (R2.14). */
async function revokeGrants(env: WorkerEnv, user: number): Promise<Response> {
  try {
    return await askGrants(env, user, "revoke-all", {});
  } catch (error) {
    if (error instanceof GrantRefused) {
      return error.response;
    }
    throw error;
  }
}

/**
 * `POST /webhook`: a correctly signed delivery goes to the object of its installation.
 * A user's revocation of the App names none and deletes their MCP grants; any other
 * delivery that names none is acknowledged and dropped (R4.31).
 */
async function webhook(
  request: Request,
  env: WorkerEnv,
  secret: string,
): Promise<Response> {
  if (request.method !== "POST") {
    throw new WorkerError(405, "METHOD_NOT_ALLOWED", "POST a webhook");
  }
  const body = await request.arrayBuffer();
  const header = request.headers.get("x-hub-signature-256");
  if (!(await verifySignature(secret, body, header))) {
    log("WEBHOOK_SIGNATURE_INVALID");
    const message = "The signature does not match";
    throw new WorkerError(401, "WEBHOOK_SIGNATURE_INVALID", message);
  }
  let payload: unknown;
  try {
    payload = JSON.parse(new TextDecoder().decode(body));
  } catch {
    throw new WorkerError(400, "WEBHOOK_PAYLOAD_INVALID", "The payload is not JSON");
  }
  const event = request.headers.get("x-github-event") ?? "";
  const user = revokingUser(event, payload);
  if (user !== undefined) {
    return revokeGrants(env, user);
  }
  const id = installationOfPayload(payload);
  if (id === undefined) {
    log("INSTALLATION_MISSING", { event });
    return json(200, { state: "ignored", code: "INSTALLATION_MISSING" });
  }
  const url = new URL(`/installations/${id}/webhook`, request.url);
  return queueOf(env, id).fetch(
    new Request(url, { method: "POST", headers: request.headers, body }),
  );
}

/**
 * What `/live` adds to the build: the summary of the Owner's installation, when one is
 * set, and of no other. Without one it adds nothing, also when the object fails, so
 * that the build can always be read (R5.93).
 */
async function liveSummaryOf(request: Request, env: WorkerEnv): Promise<object> {
  const id = liveInstallationOf(env);
  if (id === undefined) {
    return {};
  }
  try {
    const url = new URL(`/installations/${id}/live`, request.url);
    const answer = await queueOf(env, id).fetch(new Request(url));
    const summary: unknown = answer.ok ? await answer.json() : undefined;
    if (typeof summary === "object" && summary !== null && "hosts" in summary) {
      return summary;
    }
  } catch {
    // Logged below like any other answer without a summary.
  }
  log("LIVE_UNAVAILABLE");
  return {};
}

async function handle(request: Request, env: WorkerEnv): Promise<Response> {
  const { pathname } = new URL(request.url);
  const config = readConfig(env);
  const live = request.method === "GET" && pathname === "/live";
  if (onlyUserOf(env) !== undefined && !live && !isMcpPath(pathname)) {
    throw notFound();
  }
  // Only reading methods: an MCP client set to the root by mistake posts, and must see
  // an error rather than a web page.
  if (pathname === "/" && (request.method === "GET" || request.method === "HEAD")) {
    return new Response(null, { status: 301, headers: { location: rootTarget } });
  }
  if (pathname === "/webhook") {
    return webhook(request, env, config.webhookSecret);
  }
  if (live) {
    const summary = await liveSummaryOf(request, env);
    // The JSON is no page for readers, so search engines are told not to index it.
    return json(200, { build: bundleBuild(), ...summary }, {
      "x-robots-tag": "noindex",
    });
  }
  if (request.method === "GET" && pathname === "/installed") {
    return installed(realDeps, config, request);
  }
  if (request.method === "GET" && pathname === "/exclusion") {
    return exclusionRead(realDeps, config, request);
  }
  if (request.method === "POST" && pathname === "/exclusion") {
    return exclusionAnswer(realDeps, config, request);
  }
  if (request.method === "GET" && pathname === "/installations") {
    return myInstallations(
      realDeps,
      request,
      (id, mine) => forwardBounded(queueOf(env, id), mine),
    );
  }
  if (request.method === "GET" && pathname === "/usage") {
    return usageRead(realDeps, config, request, (read) =>
      usageObject(env.QUEUE).fetch(read));
  }
  if (isMcpPath(pathname)) {
    return mcpRoutes(realDeps, env, config, request);
  }
  const target = installationPath(pathname);
  // A delivery reaches an object only through `/webhook`, which checks its signature,
  // and `/mine` and `/live` only from this entry, which names the user or chose the
  // installation.
  const internal = ["/webhook", "/mine", "/live"];
  if (target === undefined || internal.includes(target.path)) {
    throw notFound();
  }
  // The forward is this invocation's first subrequest. Setting the count here replaces
  // whatever the caller sent.
  const forwarded = new Request(request);
  forwarded.headers.set(usedHeader, "1");
  return forwardBounded(queueOf(env, target.installation), forwarded);
}

export default {
  async fetch(request: Request, env: WorkerEnv): Promise<Response> {
    try {
      return await handle(request, env);
    } catch (error) {
      return failure(error);
    }
  },
};
