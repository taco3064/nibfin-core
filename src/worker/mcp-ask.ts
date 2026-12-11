// The entry's requests to a user's grant object (`mcp-grants.ts`), and how an answer
// that refuses one, there or from an installation's object, is told apart from a used
// up Cloudflare quota (Proposal R2.15).
import type { WorkerEnv } from "./config.ts";
import { failure, isQuotaError, quotaCode } from "./http.ts";

/** An object's answer that refused a request, with its code and message. */
export class GrantRefused extends Error {
  readonly status: number;
  readonly code: string;
  readonly response: Response;

  constructor(response: Response, code: string, message: string) {
    super(message);
    this.name = "GrantRefused";
    this.status = response.status;
    this.code = code;
    this.response = response;
  }
}

/** An installation object's answer that its Cloudflare quota is used up. */
export class ObjectQuota extends Error {
  readonly response: Response;

  constructor(response: Response) {
    super("An installation's object is out of quota");
    this.name = "ObjectQuota";
    this.response = response;
  }
}

/** Posts `body` to the grant object of the GitHub user `userId`. */
export async function askGrants(
  env: WorkerEnv,
  userId: number,
  path: string,
  body: object,
): Promise<Response> {
  const stub = env.QUEUE.get(env.QUEUE.idFromName(`mcp-user:${userId}`));
  const url = `https://worker.internal/mcp/${path}`;
  const answer = await stub.fetch(
    new Request(url, { method: "POST", body: JSON.stringify(body) }));
  if (!answer.ok) {
    const { code, message } = await answer.clone().json() as
      { code: string; message: string };
    throw new GrantRefused(answer, code, message);
  }
  return answer;
}

export interface Quota {
  message: string;
  reset_at: string;
  retryAfter: string;
}

/**
 * What a used up quota says, whether Cloudflare refused the entry's own call or the
 * grant object or an installation's answered so; undefined for any other error.
 */
export async function quotaOf(error: unknown): Promise<Quota | undefined> {
  let response: Response;
  if (isQuotaError(error)) {
    response = failure(error);
  } else if (
    error instanceof ObjectQuota ||
    (error instanceof GrantRefused && error.code === quotaCode)
  ) {
    response = error.response;
  } else {
    return undefined;
  }
  const { message, reset_at } = await response.json() as Omit<Quota, "retryAfter">;
  return { message, reset_at, retryAfter: response.headers.get("retry-after")! };
}
