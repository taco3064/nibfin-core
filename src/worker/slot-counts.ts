// The slot and job counts that `/live` and `/status` answer.
import { type HostView, isStarted, type Job } from "./queue.ts";

/**
 * The counts of `jobs` over the connected hosts `online`: the providers' slots, the
 * verification slots apart from them (R5.94), and the queued and running jobs.
 */
export function slotCounts(jobs: readonly Job[], online: readonly HostView[]) {
  const slots: Record<string, { total: number; busy: number }> = {};
  // The slots of hosted hosts never take work, so they are not counted.
  const working = online.filter((host) => host.hosted !== true);
  for (const host of working) {
    for (const [provider, count] of host.slots) {
      slots[provider] ??= { total: 0, busy: 0 };
      slots[provider].total += count;
    }
  }
  const onWorking = (job: Job) => working.some((host) => host.id === job.host);
  // The jobs that take a slot on a connected host: `busy` counts them and the live
  // details list them, so the two cannot disagree.
  const busy = jobs.filter(
    (job): job is Job & { provider: string } =>
      job.provider !== undefined && onWorking(job),
  );
  for (const job of busy) {
    slots[job.provider] ??= { total: 0, busy: 0 };
    slots[job.provider].busy += 1;
  }
  const verification = {
    total: working.reduce((sum, host) => sum + (host.verification ?? 0), 0),
    busy: jobs.filter((job) => job.verifyStage !== undefined && onWorking(job)).length,
  };
  const running = jobs.filter(isStarted).length;
  return { slots, verification, queued: jobs.length - running, running, busy };
}
