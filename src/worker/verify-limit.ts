// The wait limits of the verification line's stages (Proposal R3.79). No timer, alarm
// or poll exists (R1.15): both are checked while the Worker handles another event. A
// host's stage job counts from its start and is stopped. A workflow stage runs on
// GitHub, so the pass that waits for it says when a next pass is worth queueing.
import type { DurableObjectStorage } from "cloudflare:workers";
import { lineLimitKey, lineLimitPrefix, jobPrefix } from "./keys.ts";
import { isStarted, type Job } from "./queue.ts";
import { isRegistered } from "./registry.ts";
import { queuePass, stopTimedOut } from "./verify-stop.ts";

const minute = 60 * 1000;

/** What is kept of the stage that a repository's line waits for. */
interface LineLimit {
  repo: string;
  /** From when an event queues a pass. */
  at: number;
  /** How long after that pass an event queues another, if none replaced the entry. */
  minutes: number;
  /** The pass job that said so. */
  job: string;
}

/** Keeps what the running pass `job` says; a later call replaces it. */
export async function setLineLimit(
  storage: DurableObjectStorage,
  job: Job,
  minutes: number,
  now: number,
): Promise<void> {
  const limit: LineLimit = {
    repo: job.repo, at: now + minutes * minute, minutes, job: job.id,
  };
  await storage.put(lineLimitKey(job.repo), limit);
}

/**
 * Removes the entry of the repository of the pass `job`, which ended: its line waits for
 * no workflow run any more. An entry that the same pass set is kept, unless `own` says
 * that no pass can work for this repository, as when the App is not installed there.
 */
export async function dropLineLimit(
  storage: DurableObjectStorage,
  job: Job,
  own = false,
): Promise<void> {
  const limit = await storage.get<LineLimit>(lineLimitKey(job.repo));
  if (limit !== undefined && (own || limit.job !== job.id)) {
    await storage.delete(lineLimitKey(job.repo));
  }
}

/** Whether the host's stage job `job` has run for its whole limit. */
function isPastLimit(job: Job, now: number): boolean {
  const minutes = job.verifyStage?.timeoutMinutes;
  return isStarted(job) && minutes !== undefined &&
    now - job.startedAt! >= minutes * minute;
}

/**
 * Stops the host stage jobs past their limit, but not `reported`, whose end the event
 * reports, and queues a pass for each workflow stage whose time to be looked at has
 * come. `send` tells a host to stop. Returns whether anything was queued; the caller
 * then moves the queue on.
 */
export async function checkStageLimits(
  storage: DurableObjectStorage,
  now: number,
  send: (host: string, id: string) => void,
  reported?: string,
): Promise<boolean> {
  let queued = false;
  const jobs = [...(await storage.list<Job>({ prefix: jobPrefix })).values()];
  for (const job of jobs) {
    if (job.id !== reported && isPastLimit(job, now) &&
      await isRegistered(storage, job.repo)) {
      await stopTimedOut(storage, job, now, send);
      queued = true;
    }
  }
  const limits = await storage.list<LineLimit>({ prefix: lineLimitPrefix });
  for (const [key, limit] of limits) {
    if (now < limit.at) {
      continue;
    }
    if (!(await isRegistered(storage, limit.repo))) {
      await storage.delete(key);
      continue;
    }
    // Moved on in the same write, so that a pass which fails is repeated by a later
    // event without a tight loop.
    const next: LineLimit = { ...limit, at: now + limit.minutes * minute };
    await queuePass(storage, limit.repo, now, [storage.put(key, next)]);
    queued = true;
  }
  return queued;
}
