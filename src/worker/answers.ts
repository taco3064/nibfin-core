// What the Nibfin Worker answers about its jobs: the 24 hours of job records, and the
// answers of `/live` and `/status`.
import type { DurableObjectStorage } from "cloudflare:workers";
import { listHosts } from "./hosts.ts";
import { recordPrefix } from "./keys.ts";
import { jobItems } from "./job-items.ts";
import { limitDiagnostics } from "./offline-limit.ts";
import { type HostView, type Job, type JobRecord, recordAge } from "./queue.ts";
import { slotCounts } from "./slot-counts.ts";
import { busyDetails } from "./titles.ts";

/** Where an answer reads the Worker's state from. */
export interface Sources {
  storage: DurableObjectStorage;
  jobs: () => Promise<Job[]>;
  /** The connected hosts, by the same check that dispatch uses. */
  connected: () => Promise<HostView[]>;
}

/** The records of the last 24 hours, removing older ones (no timer does it). */
export async function keptRecords(
  storage: DurableObjectStorage,
  now: number,
): Promise<JobRecord[]> {
  const stored = await storage.list<JobRecord>({ prefix: recordPrefix });
  const kept: JobRecord[] = [];
  for (const [key, record] of stored) {
    if (record.endedAt < now - recordAge) {
      await storage.delete(key);
    } else {
      kept.push(record);
    }
  }
  return kept;
}

async function counts(sources: Sources) {
  const jobs = await sources.jobs();
  const online = await sources.connected();
  return { online, jobs, ...slotCounts(jobs, online) };
}

/**
 * The body of `GET /live`: the bundle's build commit and counts. Only with `details`,
 * which the owner opts into, `jobs` also names the repository, Issue and stage of each
 * busy slot. A host or Runner name, host id or job id is never answered.
 */
export async function liveAnswer(
  sources: Sources,
  build: string | null,
  details: boolean | undefined,
) {
  const hosts = await listHosts(sources.storage);
  const { online, slots, verification, queued, running, busy } = await counts(sources);
  return {
    build,
    hosts: { online: online.length, total: hosts.length },
    slots,
    verification,
    queued,
    running,
    ...(details ? { jobs: await busyDetails(sources.storage, busy) } : {}),
  };
}

/**
 * The body of `GET /status`: hosts with slots and busy counts, the queue's counts, each
 * of its jobs with its host and waiting reason, the records of the 24 hours before
 * `now()` and the diagnostics of the repositories' offline limits.
 */
export async function statusAnswer(sources: Sources, now: () => number) {
  const { online, slots, verification, queued, running, jobs } = await counts(sources);
  const hosts = (await listHosts(sources.storage)).map((host) => {
    const view = online.find((item) => item.id === host.id);
    return {
      name: host.name,
      login: host.login,
      online: view !== undefined,
      slots: Object.fromEntries(view?.slots ?? []),
      verification: view?.verification ?? 0,
      busy: jobs.filter((job) => job.host === host.id).length,
    };
  });
  const records = await keptRecords(sources.storage, now());
  const items = jobItems(jobs, online);
  const diagnostics = await limitDiagnostics(sources.storage);
  const counted = { slots, verification, queued, running };
  return { hosts, ...counted, jobs: items, records, diagnostics };
}
