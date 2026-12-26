// How a job on the host ended, and the next step the status feed names for one that is
// held because writing its end failed.
import {
  codeOf,
  describeFailure,
  MemoryExhaustedError,
  memoryExit,
} from "../stages/pending.ts";
import type { JobLog } from "./job-log.ts";
import type { Podman } from "./podman.ts";

/** How a job ended: the result `done` carries, and the cause of a failure. */
export interface Outcome {
  result: string;
  failed: boolean;
  cause?: Error;
  /** The exit code of a container that ran and failed. */
  exit?: number;
  /** Core reported this failure's cause code. */
  reported?: boolean;
}

/** The result of a Job whose Issue was closed while it ran; not a failure. */
export const issueClosed = "ISSUE_CLOSED";

export const success: Outcome = { result: "success", failed: false };

/** A failure in steps 3 to 6; every error there is an `Error`. */
export function failure(error: unknown): Outcome {
  const cause = error as Error;
  return { result: codeOf(cause) ?? "HOST_JOB_FAILED", failed: true, cause };
}

/** A failure Core reported by its code; the Job log holds its message. */
class ReportedCauseError extends Error {
  readonly code: string;

  constructor(stage: string, code: string) {
    super(`The \`${stage}\` Job failed with \`${code}\`; see the Job log.`);
    this.name = "ReportedCauseError";
    this.code = code;
  }
}

/**
 * How a container that exited with `code` ended; `cause` is the code Core reported,
 * if any (Proposal R4.58). Exit 137 is a `SIGKILL`: Core's, for a failed job the
 * memory budget cost a process, or the job's command being killed, whose code the
 * container's init program passes on.
 * It is memory only when Podman recorded an OOM kill (`oomKilled` true) or could not
 * say (undefined); a 137 with `oomKilled` false, such as a `podman stop`, is an
 * ordinary failure (R6.35).
 */
export function exitOutcome(
  code: number,
  stage: string,
  cause?: string,
  oomKilled?: boolean,
): Outcome {
  if (code === 0) {
    return success;
  }
  const failed = { failed: true, exit: code, reported: cause !== undefined };
  if (cause === issueClosed) {
    return { ...failed, result: issueClosed, failed: false };
  }
  if (code === memoryExit && oomKilled !== false) {
    const exhausted = new MemoryExhaustedError(stage);
    return { ...failed, result: exhausted.code, cause: exhausted };
  }
  if (cause !== undefined) {
    return { ...failed, result: cause, cause: new ReportedCauseError(stage, cause) };
  }
  return { ...failed, result: "JOB_FAILED" };
}

/**
 * Whether Podman recorded an OOM kill for the container `name` that exited with
 * `code`; asked only for 137. Undefined when it is not asked or its state cannot be
 * read or says nothing, which counts as memory.
 */
export async function recordedOomKill(
  podman: Podman,
  name: string,
  code: number,
  log: JobLog,
): Promise<boolean | undefined> {
  if (code !== memoryExit) {
    return undefined;
  }
  try {
    return (await podman.state(name))?.oomKilled;
  } catch (error) {
    log.line(`The container's state could not be read: ${describeFailure(error)}`);
    return undefined;
  }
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
