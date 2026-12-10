// The Nibfin Worker's entry. One deployment serves many installations of the shared
// App, and each installation has its own `NibfinQueue` object, so no request for one
// reads another's rows (Proposal R2.13). The entry checks webhook signatures (R4.54)
// with the secret only it holds, answers `/live` and a user's `/installations` itself
// and hands every other request to the object of the installation it names.
import { readConfig, type WorkerEnv } from "./config.ts";
import { realDeps } from "./github.ts";
import { failure, json, log, WorkerError } from "./http.ts";
import { myInstallations } from "./my-installations.ts";
import { installationPath, notFound } from "./routes.ts";
import { verifySignature } from "./signature.ts";

export { NibfinQueue } from "./object.ts";

/**
 * The commit this bundle was built from, or null for a bundle built without one; the
 * `typeof` check keeps the missing global from throwing a ReferenceError.
 */
function bundleBuild(): string | null {
  return typeof NIBFIN_BUILD === "string" ? NIBFIN_BUILD : null;
}

/** The queue object of installation `id`. */
function queueOf(env: WorkerEnv, id: number) {
  return env.QUEUE.get(env.QUEUE.idFromName(`installation:${id}`));
}

/** The App installation a delivery is about (`installation.id`), if it names one. */
function installationOfPayload(payload: unknown): number | undefined {
  const id = (payload as { installation?: { id?: unknown } } | null)?.installation?.id;
  return Number.isSafeInteger(id) && (id as number) > 0 ? (id as number) : undefined;
}

/**
 * `POST /webhook`: a correctly signed delivery goes to the object of its installation;
 * one that names none is acknowledged and dropped (R4.31).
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
  const id = installationOfPayload(payload);
  if (id === undefined) {
    const event = request.headers.get("x-github-event") ?? "";
    log("INSTALLATION_MISSING", { event });
    return json(200, { state: "ignored", code: "INSTALLATION_MISSING" });
  }
  const url = new URL(`/installations/${id}/webhook`, request.url);
  return queueOf(env, id).fetch(
    new Request(url, { method: "POST", headers: request.headers, body }),
  );
}

async function handle(request: Request, env: WorkerEnv): Promise<Response> {
  const { pathname } = new URL(request.url);
  const config = readConfig(env);
  if (pathname === "/webhook") {
    return webhook(request, env, config.webhookSecret);
  }
  if (request.method === "GET" && pathname === "/live") {
    return json(200, { build: bundleBuild() });
  }
  if (request.method === "GET" && pathname === "/installations") {
    return myInstallations(realDeps, request, (id, mine) => queueOf(env, id).fetch(mine));
  }
  const target = installationPath(pathname);
  // A delivery reaches an object only through `/webhook`, which checks its signature,
  // and `/mine` only from this entry, which names the user.
  if (target === undefined || ["/webhook", "/mine"].includes(target.path)) {
    throw notFound();
  }
  return queueOf(env, target.installation).fetch(request);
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
