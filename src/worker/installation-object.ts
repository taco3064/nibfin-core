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
 * The answer of installation `id` to `method` on `path`, asked with `token`. A refusal
 * is thrown with the object's own status, code and message, and a used up quota as the
 * object told it.
 */
export async function askInstallation(
  env: WorkerEnv,
  origin: string,
  id: number,
  token: string,
  path: string,
  method = "GET",
): Promise<unknown> {
  const url = `${origin}/installations/${id}${path}`;
  const headers = { authorization: `Bearer ${token}` };
  const answer = await queueOf(env, id).fetch(new Request(url, { method, headers }));
  if (!answer.ok) {
    const { code, message } = await answer.clone().json() as
      { code: string; message: string };
    if (code === quotaCode) {
      throw new ObjectQuota(answer);
    }
    throw new WorkerError(answer.status, code, message);
  }
  return answer.json();
}
