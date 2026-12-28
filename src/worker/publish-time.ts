// The time `publish_plan` and `publish_apply` have, so that both answer before an MCP
// client gives up on a call (commonly after 60 s). All times count from the tool's
// start: checks and other reads end at 35 s, a write is sent until then and waited for
// until 40 s, and reading it back ends at 50 s. Stopping for time is not a failed
// GitHub call: it throws `OutOfTime`, which the tools answer as `partial`.
import type { GitHubDeps } from "./github.ts";
import { OutOfTime } from "./subrequests.ts";

const readEndMs = 35_000;
const writeEndMs = 40_000;
const readBackEndMs = 50_000;

/** When one kind of work has to stop, by the clock `now`. */
export interface Limit {
  now: () => number;
  /** No attempt starts from this time on. */
  startBy: number;
  /** An attempt in flight ends at this time. */
  endBy: number;
}

/** The limits of a call that started at `started`. */
export function limitsFrom(now: () => number, started: number) {
  const limit = (start: number, end: number): Limit =>
    ({ now, startBy: started + start, endBy: started + end });
  return {
    read: limit(readEndMs, readEndMs),
    send: limit(readEndMs, writeEndMs),
    readBack: limit(readBackEndMs, readBackEndMs),
  };
}

/**
 * What `run` answers, unless `limit` ends first: then `OutOfTime`, and the signal given
 * to `run` aborts. The timer is cleared before this returns, so none outlives the
 * request.
 */
export async function within<T>(
  limit: Limit,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const now = limit.now();
  if (now >= limit.startBy) {
    throw new OutOfTime();
  }
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      // Rejects first, so that what the abort fails does not answer instead.
      reject(new OutOfTime());
      abort.abort();
    }, limit.endBy - now);
  });
  try {
    return await Promise.race([run(abort.signal), late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * `deps` whose attempts, their bodies included, end with `limit`, and whose retry waits
 * do not start when the next attempt could not.
 */
export function timed(deps: GitHubDeps, limit: Limit): GitHubDeps {
  return {
    ...deps,
    fetch: (input, init) => within(limit, async (signal) => {
      const either = init?.signal ? AbortSignal.any([init.signal, signal]) : signal;
      const response = await deps.fetch(input, { ...init, signal: either });
      // Reads the body of a copy, so that one that hangs ends here too. A body that
      // fails otherwise is left to the caller, which reads the response itself.
      await response.clone().arrayBuffer().catch(() => undefined);
      return response;
    }),
    wait: async (seconds) => {
      if (limit.now() + seconds * 1000 >= limit.startBy) {
        throw new OutOfTime();
      }
      await deps.wait(seconds);
    },
  };
}
