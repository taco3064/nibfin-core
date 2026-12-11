// How a job on the host ended, and the next step the status feed names for one that is
// held because writing its end failed.
import { codeOf, MemoryExhaustedError, memoryExit } from "../stages/pending.ts";

/** How a job ended: the result `done` carries, and the cause of a failure. */
export interface Outcome {
  result: string;
  failed: boolean;
  cause?: Error;
  /** The exit code of a container that ran and failed. */
  exit?: number;
}

export const success: Outcome = { result: "success", failed: false };

/** A failure in steps 3 to 6; every error there is an `Error`. */
export function failure(error: unknown): Outcome {
  const cause = error as Error;
  return { result: codeOf(cause) ?? "HOST_JOB_FAILED", failed: true, cause };
}

// Exit 137 is a `SIGKILL`: Core's, for a failed job the memory budget cost a process,
// or the container's own first process being killed (R6.35).
export function exitOutcome(code: number, stage: string): Outcome {
  if (code === 0) {
    return success;
  }
  if (code === memoryExit) {
    const cause = new MemoryExhaustedError(stage);
    return { result: cause.code, failed: true, exit: code, cause };
  }
  return { result: "JOB_FAILED", failed: true, exit: code };
}

/** The next step of a job held because its stage's result could not be written. */
export function resultNext(repo: string): string {
  return (
    "the stage's result could not be written or confirmed: fix the Nibfin App's " +
    `access to GitHub for ${repo}. The write is retried on this host's next event ` +
    "(a reconnect, a new job, another job leaving the host) or when nibfin-host " +
    "restarts"
  );
}

/**
 * The next step of a job held because its failure report failed: no timer retries the
 * report (Proposal R1.15), a host event does.
 */
export function reportNext(repo: string): string {
  return (
    "pending could not be added or confirmed: fix the Nibfin App's access to " +
    `GitHub for ${repo}. The report is retried on this host's next event (a ` +
    "reconnect, a new job, another job leaving the host) or when nibfin-host restarts"
  );
}
