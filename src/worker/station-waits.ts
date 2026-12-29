// Jobs that the Worker sent to a station which has no free place for them yet. The
// Worker stored each as started, and dispatch goes on taking it so: the job holds its
// place, blocks later jobs of its subject and can be taken back. Only what is shown
// differs: the station names such jobs in `hello`, and the views list and count them
// as queued.
import { type HostView, isStarted, type Job } from "./queue.ts";

const jobIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** A station has at most 64 places for agent jobs and 64 for verification stages. */
const maxWaitingJobs = 128;

/**
 * The job ids a `hello` names as waiting, or undefined when it names none. The value
 * comes from the station and is kept on its socket, whose space is limited: only
 * distinct job ids are kept, at most `maxWaitingJobs`. Anything else is dropped and
 * never makes the `hello` invalid.
 */
export function waitingJobsOf(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const ids = new Set(value.filter((id): id is string =>
    typeof id === "string" && jobIdPattern.test(id)));
  return ids.size === 0 ? undefined : [...ids].slice(0, maxWaitingJobs);
}

/**
 * The ids of the jobs that wait on their station. A report counts only for a job
 * started on the very host that made it, while that host is connected.
 */
export function stationWaits(
  jobs: readonly Job[],
  hosts: readonly HostView[],
): Set<string> {
  const reported = new Map(hosts.map((host) => [host.id, new Set(host.waitingJobs)]));
  return new Set(jobs
    .filter((job) => isStarted(job) && reported.get(job.host!)?.has(job.id) === true)
    .map((job) => job.id));
}

/**
 * `host` with the places to show while some of its `jobs` wait on it. The count it
 * declared includes its waiting jobs, so while one waits no more places are shown than
 * jobs run there, and none looks free. Agent jobs and verification stages take places
 * of their own, so each is judged apart.
 */
function shownHost(
  host: HostView,
  jobs: readonly Job[],
  waits: ReadonlySet<string>,
): HostView {
  const own = jobs.filter((job) => job.host === host.id);
  const agents = own.filter((job) => job.provider !== undefined);
  const stages = own.filter((job) => job.verifyStage !== undefined);
  const waiting = (list: readonly Job[]) => list.some((job) => waits.has(job.id));
  const running = (list: readonly Job[]) =>
    list.filter((job) => !waits.has(job.id)).length;
  const shown = { ...host };
  if (waiting(agents)) {
    const count = running(agents);
    shown.station = { ...host.station, jobs: Math.min(host.station.jobs, count) };
    shown.slots = host.slots.map(([name, n]) => [name, Math.min(n, count)] as const);
  }
  if (waiting(stages)) {
    shown.verification = Math.min(host.verification ?? 0, running(stages));
  }
  return shown;
}

/** `job` as a queued one, which no host runs. */
function queuedForm(job: Job): Job {
  const queued = { ...job };
  delete queued.host;
  delete queued.provider;
  delete queued.startedAt;
  return queued;
}

/**
 * `jobs` and `hosts` as the counts are to take them, and never as dispatch does: a job
 * that waits on its station is a queued one. Give it all of the installation's jobs,
 * before any is left out for the reader, so that the places do not depend on who asks.
 */
export function shownState(jobs: readonly Job[], hosts: readonly HostView[]) {
  const waits = stationWaits(jobs, hosts);
  return {
    jobs: jobs.map((job) => waits.has(job.id) ? queuedForm(job) : job),
    hosts: hosts.map((host) => shownHost(host, jobs, waits)),
  };
}
