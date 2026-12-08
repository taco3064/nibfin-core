// What a push to the default branch does to the verification stages that hosts run.
import type { DurableObjectStorage } from "cloudflare:workers";
import { listHosts } from "./hosts.ts";
import { log } from "./http.ts";
import { jobKey, recordKey, seqKey, stopKey } from "./keys.ts";
import {
  isStarted,
  type Job,
  merged,
  mergeTarget,
  recordOf,
  type Wake,
} from "./queue.ts";
import { isRegistered } from "./registry.ts";

/**
 * Stops the verification stages that hosts run for a commit of the registered `repo`
 * other than the one the push `payload` put on its default branch (`after`); a
 * deployment finishes (R3.64).
 * Each stopped job leaves the queue with a record and a stop notice, `send` tells its
 * host, and one pass over the repository's line is queued with them. That pass reads the
 * head from GitHub, so the line goes on even when an older push arrives late and
 * nothing else would wake it. Returns whether a job was stopped; the caller then moves
 * the queue on.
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
  const jobs = [...(await storage.list<Job>({ prefix: "job:" })).values()];
  const stopped = jobs.filter(
    (job) =>
      isStarted(job) &&
      job.repo.toLowerCase() === name &&
      job.verifyStage !== undefined &&
      job.verifyStage.stage !== "deploy" &&
      job.verifyStage.target !== after,
  );
  if (stopped.length === 0) {
    return false;
  }
  const wake: Wake = {
    repo: stopped[0].repo,
    subject: { verify: true },
    stage: "verify",
    writers: [],
    unconditional: true,
  };
  const hosts = new Map((await listHosts(storage)).map((host) => [host.id, host.name]));
  const queued = mergeTarget(jobs, wake);
  const seq = ((await storage.get<number>(seqKey)) ?? 0) + 1;
  const pass: Job = queued === undefined
    ? { ...wake, id: crypto.randomUUID(), seq, queuedAt: now }
    : merged(queued, wake);
  // Issued without an `await` between them, so storage applies all or none.
  const writes: Array<Promise<unknown>> = [storage.put(jobKey(pass.id), pass)];
  if (queued === undefined) {
    writes.push(storage.put(seqKey, seq));
  }
  for (const job of stopped) {
    // A started job names its host, and revoking a host queues its jobs again.
    const host = job.host!;
    const record = recordOf(job, hosts.get(host)!, "JOB_STOPPED", now);
    writes.push(
      storage.delete(jobKey(job.id)),
      storage.put(stopKey(host, job.id), job.id),
      storage.put(recordKey(record, job.id), record),
    );
  }
  await Promise.all(writes);
  for (const job of stopped) {
    const { stage } = job.verifyStage!;
    log("JOB_STOPPED", { id: job.id, repo: job.repo, stage });
    send(job.host!, job.id);
  }
  log(queued === undefined ? "JOB_QUEUED" : "JOB_MERGED", {
    repo: wake.repo,
    stage: wake.stage,
    id: pass.id,
  });
  return true;
}
