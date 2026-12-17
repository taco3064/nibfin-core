// The entry's call to an installation's Durable Object, with a bounded wait. Cloudflare
// sets no time limit on such a call, and when the daily free limit is used up a call
// can stall instead of failing; the entry then still answers before the client gives up
// (Proposal R2.15).
import { json, log, quotaAnswer, quotaCode, quotaKnown, rememberQuota } from "./http.ts";

/** The code of the answer when an installation's object gave none in time. */
export const noAnswerCode = "INSTALLATION_NO_ANSWER";

/** How long the entry waits for an object; `gh nibfin` gives up after 60 s. */
export const deadlineMs = 45_000;

/**
 * The object's answer to `request`. It settles on the answer's headers, so a WebSocket
 * upgrade or a streamed body is not cut off. If the object gives no answer within
 * `deadline`, the entry answers the quota when this isolate knows it is used up, and
 * otherwise `503 INSTALLATION_NO_ANSWER`. A thrown error is left to the caller.
 */
export async function forwardBounded(
  stub: { fetch(request: Request): Promise<Response> },
  request: Request,
  deadline = deadlineMs,
  now: () => number = Date.now,
): Promise<Response> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), deadline);
  });
  let answer: Response | undefined;
  try {
    answer = await Promise.race([stub.fetch(request), late]);
  } finally {
    clearTimeout(timer);
  }
  if (answer === undefined) {
    if (quotaKnown(now())) {
      return quotaAnswer(now());
    }
    log(noAnswerCode, { status: 503 });
    return json(503, {
      code: noAnswerCode,
      message: "The installation's storage did not answer in time",
    });
  }
  if (answer.status === 503) {
    const body = await answer.clone().json().catch(() => undefined) as
      { code?: unknown; reset_at?: unknown } | undefined;
    const reset = typeof body?.reset_at === "string" ? Date.parse(body.reset_at) : NaN;
    if (body?.code === quotaCode && !Number.isNaN(reset)) {
      rememberQuota(reset);
    }
  }
  return answer;
}
