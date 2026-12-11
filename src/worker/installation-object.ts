// The entry's way to an installation's Durable Object, and the requests an MCP tool makes
// to it: the same ones `gh nibfin` sends, with the signed-in user's own GitHub token, so
// the object applies the same checks (Proposal R5.20, R14.1).
import type { WorkerEnv } from "./config.ts";
import { quotaCode, WorkerError } from "./http.ts";
import { ObjectQuota } from "./mcp-ask.ts";

/** The queue object of installation `id`. */
export function queueOf(env: WorkerEnv, id: number) {
  return env.QUEUE.get(env.QUEUE.idFromName(`installation:${id}`));
}

/**
 * The answer of installation `id` to `method` on `path`, asked with `token` and with
 * `body` if one is given: an object as JSON, a string as it is, as markdown. A
 * refusal is thrown with the object's own status, code, message and further fields,
 * and a used up quota as the object told it.
 */
export async function askInstallation(
  env: WorkerEnv,
  origin: string,
  id: number,
  token: string,
  path: string,
  method = "GET",
  body?: object | string,
): Promise<unknown> {
  const url = `${origin}/installations/${id}${path}`;
  const headers = {
    authorization: `Bearer ${token}`,
    ...(typeof body === "string" ? { "content-type": "text/markdown" } : {}),
  };
  const sent = typeof body === "object" ? JSON.stringify(body) : body;
  const request = new Request(url, { method, headers, body: sent });
  const answer = await queueOf(env, id).fetch(request);
  if (!answer.ok) {
    const { code, message, ...details } = await answer.clone().json() as
      { code: string; message: string } & Record<string, unknown>;
    if (code === quotaCode) {
      throw new ObjectQuota(answer);
    }
    const further = Object.keys(details).length > 0 ? details : undefined;
    throw new WorkerError(answer.status, code, message, further);
  }
  return answer.json();
}
