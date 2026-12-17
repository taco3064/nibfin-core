// Responses, errors and log lines of the Nibfin Worker. Every answer and every log
// line carries a stable code; nothing here ever writes a body, token, key or secret.

/** A request the Worker answers with `status` and the stable `code`. */
export class WorkerError extends Error {
  readonly status: number;
  readonly code: string;
  /** Further fields of the answer's body; they never hold a credential. */
  readonly details: Record<string, unknown> | undefined;

  constructor(
    status: number,
    code: string,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "WorkerError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

/** A JSON answer that no cache keeps. */
export function json(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
      ...headers,
    },
  });
}

/** One log line: the code and a few plain fields, never a body or a credential. */
export function log(code: string, fields: Record<string, string | number> = {}): void {
  console.log(JSON.stringify({ code, ...fields }));
}

/** The code of the answer when a Cloudflare daily free limit is used up. */
export const quotaCode = "CLOUDFLARE_QUOTA_EXCEEDED";

/**
 * Whether `error` is Cloudflare refusing a Durable Objects call because a daily limit
 * of the free plan is used up. Cloudflare documents that such calls fail but not with
 * which text; this is the reported one,
 * `Exceeded allowed rows read in Durable Objects free tier.`
 */
export function isQuotaError(error: unknown): boolean {
  return error instanceof Error && error.message.startsWith("Exceeded allowed ") &&
    error.message.includes(" in Durable Objects free tier");
}

/**
 * The latest reset time (epoch milliseconds) of a quota answer this isolate produced or
 * passed on. Only a time, never persisted: the quota is Worker-wide, so it holds for
 * every installation until then.
 */
let quotaResetAt = 0;

/**
 * Remembers that the quota is used up until `reset` (epoch milliseconds). An earlier
 * time replaces a later one only with `replace`, which tests use to start afresh.
 */
export function rememberQuota(reset: number, replace = false): void {
  quotaResetAt = replace ? reset : Math.max(quotaResetAt, reset);
}

/** Whether this isolate has seen a quota answer whose reset time is still ahead. */
export function quotaKnown(now: number): boolean {
  return quotaResetAt > now;
}

/** The free plan's daily limits start anew at 00:00 UTC. */
export function quotaAnswer(now: number): Response {
  const day = new Date(now);
  const reset = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate() + 1);
  rememberQuota(reset);
  const reset_at = new Date(reset).toISOString();
  const message =
    `Cloudflare's daily free limit is used up; it starts anew at ${reset_at}`;
  log(quotaCode, { status: 503 });
  return json(
    503,
    { code: quotaCode, message, quota: "durable_objects", reset_at },
    { "retry-after": String(Math.ceil((reset - now) / 1000)) },
  );
}

/**
 * The answer to a failed request: a `WorkerError` with its own status and code, a used
 * up quota as `503` with its reset time, and any other error as `500 WORKER_FAILED`
 * without its message, which nothing here controls.
 */
export function failure(error: unknown, now = Date.now()): Response {
  if (isQuotaError(error)) {
    return quotaAnswer(now);
  }
  if (error instanceof WorkerError) {
    log(error.code, { status: error.status });
    const { status, code, message, details } = error;
    return json(status, { code, message, ...details });
  }
  log("WORKER_FAILED", { error: error instanceof Error ? error.name : typeof error });
  return json(500, { code: "WORKER_FAILED", message: "The Worker failed" });
}

/** The token of an `Authorization: Bearer <token>` header. */
export function bearer(request: Request): string | undefined {
  const match = /^Bearer\s+(\S+)$/i.exec(request.headers.get("authorization") ?? "");
  return match?.[1];
}

/** Largest body a host or `gh nibfin` sends; webhooks are read apart. */
const maxBody = 16 * 1024;

/** The JSON object of a small request body; anything else is `400 BODY_INVALID`. */
export async function readBody(
  request: Request,
  limit = maxBody,
): Promise<Record<string, unknown>> {
  const text = await request.text();
  let value: unknown;
  try {
    value = text.length > limit ? undefined : JSON.parse(text === "" ? "{}" : text);
  } catch {
    value = undefined;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new WorkerError(400, "BODY_INVALID", "The body is not a small JSON object");
  }
  return value as Record<string, unknown>;
}
