// The slot and job counts that `/status` answers.
import { type HostView, isStarted, type Job, stagesOnly } from "./queue.ts";

/**
 * The counts of `jobs` over the connected hosts `online`: the hosts' shared job counts
 * and how many of them are busy (R5.79), the busy ones per provider, the verification
 * slots apart from them (R5.94), and the queued and running jobs. `slots`, with a total
 * per provider, is for readers of the older form until the release after the switch to
 * the shared App (R5.105); `shared` and `providers` replace it.
 */
export function slotCounts(jobs: readonly Job[], online: readonly HostView[]) {
  const slots: Record<string, { total: number; busy: number }> = {};
  // The job count of a host that takes only verification stages never takes work, so
  // it is not counted; its verification slots are.
  const working = online.filter((host) => !stagesOnly(host));
  for (const host of working) {
    for (const [provider, count] of host.slots) {
      slots[provider] ??= { total: 0, busy: 0 };
      slots[provider].total += count;
    }
  }
  const onHost = (hosts: readonly HostView[], job: Job) =>
    hosts.some((host) => host.id === job.host);
  // The jobs that take a slot on a connected host.
  const busy = jobs.filter(
    (job): job is Job & { provider: string } =>
      job.provider !== undefined && onHost(working, job),
  );
  for (const job of busy) {
    slots[job.provider] ??= { total: 0, busy: 0 };
    slots[job.provider].busy += 1;
  }
  const shared = {
    total: working.reduce((sum, host) => sum + host.station.jobs, 0),
    busy: busy.length,
  };
  const providers = Object.fromEntries(
    Object.entries(slots).map(([provider, count]) => [provider, { busy: count.busy }]));
  const verification = {
    total: online.reduce((sum, host) => sum + (host.verification ?? 0), 0),
    busy: jobs.filter((job) => job.verifyStage !== undefined && onHost(online, job))
      .length,
  };
  const running = jobs.filter(isStarted).length;
  const queued = jobs.length - running;
  return { slots, shared, providers, verification, queued, running };
}
