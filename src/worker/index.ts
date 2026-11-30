// The Nibfin Worker's entry: it checks webhook signatures (R4.54) with the secret
// only it holds, then hands every request to the single `NibfinQueue` object.
import { keyOptional, readConfig, type WorkerEnv } from "./config.ts";
import { failure, log, WorkerError } from "./http.ts";
import { verifySignature } from "./signature.ts";

export { NibfinQueue } from "./object.ts";

/** The name of the one queue object of this Worker. */
export const queueName = "queue";

async function handle(request: Request, env: WorkerEnv): Promise<Response> {
  const { pathname } = new URL(request.url);
  const config = readConfig(env, keyOptional(pathname));
  const stub = env.QUEUE.get(env.QUEUE.idFromName(queueName));
  if (pathname !== "/webhook") {
    return stub.fetch(request);
  }
  if (request.method !== "POST") {
    throw new WorkerError(405, "METHOD_NOT_ALLOWED", "POST a webhook");
  }
  const body = await request.arrayBuffer();
  const header = request.headers.get("x-hub-signature-256");
  if (!(await verifySignature(config.webhookSecret, body, header))) {
    log("WEBHOOK_SIGNATURE_INVALID");
    const message = "The signature does not match";
    throw new WorkerError(401, "WEBHOOK_SIGNATURE_INVALID", message);
  }
  return stub.fetch(new Request(request.url, {
    method: "POST",
    headers: request.headers,
    body,
  }));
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
