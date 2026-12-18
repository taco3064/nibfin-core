// What a push to the default branch or a passed limit does to the verification stages
// that hosts run, and the pass over the line the Worker queues itself when such a job
// leaves the queue.
import type { DurableObjectStorage } from "cloudflare:workers";
import type { HostRecord } from "./hosts.ts";
import { log } from "./http.ts";
import {
  countedKey,
  hostKey,
  jobKey,
  jobPrefix,
  seqKey,
  stopKey,
} from "./keys.ts";
import {
  isStarted,
  type Job,
  type JobRecord,
  merged,
  mergeTarget,
  recordOf,
  type Wake,
} from "./queue.ts";
import { appendRecords } from "./record-chunks.ts";
import { isRegistered } from "./registry.ts";
import { addDays, dayOf } from "./usage-days.ts";

/**
 * One pass over `repo`'s verification line, merged into the queued one when there is
 * one. `writes` stores it; the caller issues them with its own writes, without an
 * `await` between them, so that storage applies all or none.
 */
async function continuationPass(
  storage: DurableObjectStorage,
  jobs: readonly Job[],
  repo: string,
  now: number,
  reason?: string,
) {
  const wake: Wake = {
    repo,
    subject: { verify: true },
    stage: "verify",
    writers: [],
    unconditional: true,
    ...(reason === undefined ? {} : { reason }),
  };
  const queued = mergeTarget(jobs, wake);
  const seq = ((await storage.get<number>(seqKey)) ?? 0) + 1;
  const pass: Job = queued === undefined
    ? { ...wake, id: crypto.randomUUID(), seq, queuedAt: now }
    : merged(queued, wake);
  const writes = (): Array<Promise<unknown>> => [
    storage.put(jobKey(pass.id), pass),
    ...(queued === undefined ? [storage.put(seqKey, seq)] : []),
  ];
  const logQueued = () =>
    log(queued === undefined ? "JOB_QUEUED" : "JOB_MERGED", {
      repo,
      stage: pass.stage,
      id: pass.id,
    });
  return { writes, logQueued };
}

/** Queues one pass over `repo`'s line in the same write as the caller's `writes`. */
export async function queuePass(
  storage: DurableObjectStorage,
  repo: string,
  now: number,
  writes: ReadonlyArray<Promise<unknown>>,
): Promise<void> {
  const jobs = [...(await storage.list<Job>({ prefix: jobPrefix })).values()];
  const pass = await continuationPass(storage, jobs, repo, now);
  await Promise.all([...writes, ...pass.writes()]);
  pass.logQueued();
}

/**
 * The write that starts the daily counts with the installation's first record, as if
 * every day before it was counted; nothing once started. The caller issues it with the
 * record's write.
 */
async function countingStart(storage: DurableObjectStorage, now: number) {
  const started = (await storage.get(countedKey)) !== undefined;
  const before = addDays(dayOf(now), -1);
  return (): Array<Promise<unknown>> =>
    started ? [] : [storage.put(countedKey, before)];
}

/**
 * Takes the done `job` out of the queue and keeps its `record` (R4.58). The host wrote a
 * verification stage's result on GitHub, and nothing else would wake the line for it,
 * so a pass is queued in the same write to read it and move the round on.
 */
export async function removeDone(
  storage: DurableObjectStorage,
  job: Job,
  record: JobRecord,
  now: number,
): Promise<void> {
  const jobs = [...(await storage.list<Job>({ prefix: jobPrefix })).values()];
  const pass = job.verifyStage === undefined
    ? undefined
    : await continuationPass(storage, jobs, job.repo, now);
  const counting = await countingStart(storage, record.endedAt);
  const recording = await appendRecords(storage, [{ id: job.id, record }]);
  // Issued without an `await` between them, so storage applies all or none.
  await Promise.all([
    storage.delete(jobKey(job.id)),
    ...recording(),
    ...counting(),
    ...(pass?.writes() ?? []),
  ]);
  pass?.logQueued();
}

/**
 * Stops the verification stages that hosts run for a commit of the registered `repo`
 * other than the one the push `payload` put on its default branch (`after`), and drops
 * the queued ones; a deployment finishes (R3.64).
 * Each stopped job leaves the queue with a record and a stop notice, and `send` tells
 * its host. A dropped job never ran, so it only leaves the queue. One pass over the
 * repository's line is queued with them. That pass reads the head from GitHub, so the
 * line goes on even when an older push arrives late and nothing else would wake it.
 * Returns whether a job left the queue; the caller then moves the queue on.
 */
export async function stopVerification(
  storage: DurableObjectStorage,
  { repo, payload, now }: { repo: string; payload: unknown; now: number },
  send: (host: string, id: string) => void,
): Promise<boolean> {
  if (!(await isRegistered(storage, repo))) {
    return false;
  }
  const { after } = payload as { after?: unknown };
  const name = repo.toLowerCase();
  const jobs = [...(await storage.list<Job>({ prefix: jobPrefix })).values()];
  const stale = jobs.filter(
    (job) =>
      job.repo.toLowerCase() === name &&
      job.verifyStage !== undefined &&
      job.verifyStage.stage !== "deploy" &&
      job.verifyStage.target !== after,
  );
  if (stale.length === 0) {
    return false;
  }
  const push = { repo: stale[0].repo, result: "JOB_STOPPED", now };
  await removeStages(storage, jobs, stale, push, send);
  return true;
}

/**
 * Stops the stage job that ran past its limit (R3.79), in the same way as a push does.
 * The queued pass is told which job it was, to record it as failed.
 */
export async function stopTimedOut(
  storage: DurableObjectStorage,
  job: Job,
  now: number,
  send: (host: string, id: string) => void,
): Promise<void> {
  const jobs = [...(await storage.list<Job>({ prefix: jobPrefix })).values()];
  const { stage, target } = job.verifyStage!;
  const reason = `timed-out:${stage}:${target.slice(0, 7)}:${job.id}`;
  const end = { repo: job.repo, result: "JOB_TIMED_OUT", reason, now };
  await removeStages(storage, jobs, [job], end, send);
}

/**
 * Takes the stage jobs `ending` of `repo` out of the queue: a started one with a record
 * of `result` and a stop notice for its host. One pass over the line is queued with
 * them, all in one write.
 */
async function removeStages(
  storage: DurableObjectStorage,
  jobs: readonly Job[],
  ending: readonly Job[],
  { repo, result, reason, now }: {
    repo: string;
    result: string;
    reason?: string;
    now: number;
  },
  send: (host: string, id: string) => void,
): Promise<void> {
  const stopped = ending.filter(isStarted);
  const dropped = ending.filter((job) => !isStarted(job));
  // A started job names its host, and revoking a host queues its jobs again.
  const hosts = new Map(await Promise.all(stopped.map(async ({ host }) =>
    [host!, (await storage.get<HostRecord>(hostKey(host!)))!] as const)));
  const pass = await continuationPass(storage, jobs, repo, now, reason);
  // Only a stopped job gets a record.
  const counting = stopped.length > 0
    ? await countingStart(storage, now)
    : () => [];
  const ended = stopped.map((job) => ({
    id: job.id,
    record: recordOf(job, hosts.get(job.host!)!, result, now),
  }));
  const recording = await appendRecords(storage, ended);
  // Issued without an `await` between them, so storage applies all or none.
  const writes = [...pass.writes(), ...counting(), ...recording()];
  for (const job of stopped) {
    const host = job.host!;
    writes.push(
      storage.delete(jobKey(job.id)),
      storage.put(stopKey(host, job.id), job.id),
    );
  }
  writes.push(...dropped.map((job) => storage.delete(jobKey(job.id))));
  await Promise.all(writes);
  for (const job of dropped) {
    const { stage } = job.verifyStage!;
    log("JOB_DROPPED", { id: job.id, repo: job.repo, stage });
  }
  for (const job of stopped) {
    const { stage } = job.verifyStage!;
    log(result, { id: job.id, repo: job.repo, stage });
    send(job.host!, job.id);
  }
  pass.logQueued();
}
