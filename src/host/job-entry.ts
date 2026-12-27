// What the host keeps of one job it has, and how its run ends early when the Worker
// takes the job back.
import type { HostJob } from "./job.ts";
import { logPath } from "./job-log.ts";
import type { Outcome } from "./outcome.ts";
import type { StatusJob } from "./status.ts";
import type { JobToken } from "./worker-api.ts";

export interface Entry {
  job: HostJob;
  state: "running" | "held" | "waiting";
  /** Set once Podman said that a waiting job has no container. */
  absent?: boolean;
  /** The job's usage record is written. */
  recorded?: boolean;
  code?: string;
  /** Why the job is held: the original cause, masked, and the next step. */
  reason?: string;
  startedAt: number;
  /**
   * Where the job's usage starts without a container, when it waited for a build or
   * ran one: the wait for another job's build counts for no one (R5.101).
   */
  usageFrom?: number;
  token?: JobToken;
  outcome?: Outcome;
  /**
   * The failure report or the stage's result is written; a resumed job does not write
   * it again.
   */
  reported?: boolean;
  /**
   * Aborted once the Worker told the host to stop the job. The job then does no more
   * work: no GitHub request, no relayed wake, no report and no result of its own.
   */
  stop: AbortController;
  /** A stopped job's container is removed: it takes no place and is not listed. */
  freed?: boolean;
}

/** Thrown inside a run that ends early: the job is held, handed back or stopped. */
export class Stop extends Error {}

export function isStopped(entry: Entry): boolean {
  return entry.stop.signal.aborted;
}

/** Ends the run of a job the host was told to stop, before it does anything more. */
export function unlessStopped(entry: Entry): void {
  if (isStopped(entry)) {
    throw new Stop();
  }
}

/** The job as the status feed lists it; `dir` holds its connection's logs. */
export function listedJob(
  { job, state, code, reason, startedAt }: Entry,
  connection: string | undefined,
  dir: string,
): StatusJob {
  return {
    id: job.id,
    ...(connection === undefined ? {} : { connection }),
    repo: job.repo,
    ...(job.issue === undefined ? {} : { issue: job.issue }),
    ...(job.sha === undefined ? {} : { sha: job.sha }),
    stage: job.stage,
    ...(job.provider === undefined ? {} : { provider: job.provider }),
    ...(job.verifyStage === undefined ? {} : { verifyStage: job.verifyStage }),
    state,
    ...(code === undefined ? {} : { code }),
    ...(reason === undefined ? {} : { reason }),
    startedAt: new Date(startedAt).toISOString(),
    log: logPath(dir, job.id),
  };
}
