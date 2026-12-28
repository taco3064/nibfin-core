// How many subrequests one invocation has made. A Workers Free request may make 50, and
// `init` re-reads and writes more than a fixed bound per call would allow, so it counts
// each attempt and stops before the one that would not fit.
import type { GitHubDeps } from "./github.ts";

/** The most subrequests one Workers Free invocation may make. */
export const subrequestLimit = 50;

/**
 * The header that carries the count between the entry and an installation's object. The
 * entry always sets it itself, so no caller can raise its own room.
 */
export const usedHeader = "nibfin-subrequests-used";

/** Thrown instead of starting an attempt that would not fit. */
export class OutOfRoom extends Error {
  constructor(message = "No subrequest is left in this invocation") {
    super(message);
    this.name = "OutOfRoom";
  }
}

/**
 * Thrown when the time a tool gives itself is used up. It takes the path of
 * `OutOfRoom`, so it is never told as a failed GitHub call.
 */
export class OutOfTime extends OutOfRoom {
  constructor() {
    super("The time of this call is used up");
    this.name = "OutOfTime";
  }
}

export interface Subrequests {
  used: number;
}

/** `deps` whose every fetch is counted in `count`, and refused when none is left. */
export function counted(deps: GitHubDeps, count: Subrequests): GitHubDeps {
  return {
    ...deps,
    fetch: async (input, init) => {
      if (count.used >= subrequestLimit) {
        throw new OutOfRoom();
      }
      count.used += 1;
      const response = await deps.fetch(input, init);
      // A followed redirect, as of a renamed repository, is a subrequest of its own.
      count.used += response.redirected ? 1 : 0;
      return response;
    },
  };
}

/** The count a header holds; without a usable one nothing is left. */
export function countOf(value: string | null): number {
  return value !== null && /^\d{1,3}$/.test(value)
    ? Math.min(Number(value), subrequestLimit)
    : subrequestLimit;
}
