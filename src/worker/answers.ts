// What the Nibfin Worker answers about an installation's jobs: the 24 hours of job
// records and the answer of `/status`.
import type { DurableObjectStorage } from "cloudflare:workers";
import { listHosts } from "./hosts.ts";
import { recordPrefix, suspendedKey } from "./keys.ts";
import { jobItems } from "./job-items.ts";
import { limitDiagnostics } from "./offline-limit.ts";
import { type HostView, type Job, type JobRecord, recordAge } from "./queue.ts";
import { registrantsOf, reposOf } from "./registry.ts";
import { slotCounts } from "./slot-counts.ts";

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

/** Who reads `/status`: the user of the asking host, and whether they are the admin. */
export interface Viewer {
  userId: number;
  admin: boolean;
}

/**
 * The body of `GET /status`: hosts with slots and busy counts, the queue's counts, each
 * of its jobs with its host and waiting reason, the records of the 24 hours before
 * `now()` and the diagnostics of the repositories' offline limits. The admin gets all
 * of it. Another user gets their own hosts and the slots of those, the jobs and
 * diagnostics of the repositories they registered (R5.43) and the records of what their
 * hosts ran (R5.60).
 */
export async function statusAnswer(
  sources: Sources,
  now: () => number,
  { userId, admin }: Viewer,
) {
  const { storage } = sources;
  const queue = await sources.jobs();
  const connected = await sources.connected();
  const registrants = await registrantsOf(storage, queue.map((job) => job.repo));
  const own = new Set(
    (await reposOf(storage, userId)).map(({ repo }) => repo.toLowerCase()),
  );
  const visible = ({ repo }: { repo: string }) => admin || own.has(repo.toLowerCase());
  const online = connected.filter((host) => admin || host.userId === userId);
  const { slots, verification } = slotCounts(queue, online);
  const listed = await listHosts(storage, admin ? undefined : userId);
  const hosts = listed.map((host) => {
    const view = online.find((item) => item.id === host.id);
    return {
      name: host.name,
      login: host.login,
      online: view !== undefined,
      slots: Object.fromEntries(view?.slots ?? []),
      verification: view?.verification ?? 0,
      busy: queue.filter((job) => job.host === host.id).length,
    };
  });
  const records = (await keptRecords(storage, now()))
    .filter((record) => admin || record.user === userId)
    // Left out of the JSON, which drops an undefined value.
    .map((record) => ({ ...record, user: undefined }));
  // Decided over the whole queue, so that a reason does not depend on who asks.
  const suspended = (await storage.get(suspendedKey)) !== undefined;
  const items = jobItems(queue, connected, registrants, suspended);
  const jobs = items.filter(visible);
  const running = jobs.filter((job) => job.state === "running").length;
  const diagnostics = (await limitDiagnostics(storage)).filter(visible);
  const counted = { slots, verification, queued: jobs.length - running, running };
  return { hosts, ...counted, jobs, records, diagnostics };
}
