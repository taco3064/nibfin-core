// What the Nibfin Worker answers about an installation's jobs: the 24 hours of job
// records and the answer of `/status`.
import type { DurableObjectStorage } from "cloudflare:workers";
import { listHosts } from "./hosts.ts";
import { countedKey, recordPrefix, recordRange, suspendedKey } from "./keys.ts";
import { jobItems } from "./job-items.ts";
import { limitDiagnostics } from "./offline-limit.ts";
import {
  type HostView,
  type Job,
  type JobRecord,
  recordAge,
  stagesOnly,
} from "./queue.ts";
import { registrantsOf } from "./registry.ts";
import { slotCounts } from "./slot-counts.ts";
import { dayOf } from "./usage-days.ts";

/** Where an answer reads the Worker's state from. */
export interface Sources {
  storage: DurableObjectStorage;
  jobs: () => Promise<Job[]>;
  /** The connected hosts, by the same check that dispatch uses. */
  connected: () => Promise<HostView[]>;
}

/** The most records one request looks at to remove the old ones. */
const pruned = 8;

/** The records of the last 24 hours; no older record is read. */
export async function recentRecords(
  storage: DurableObjectStorage,
  now: number,
): Promise<JobRecord[]> {
  const found = await storage.list<JobRecord>(recordRange(now - recordAge));
  return [...found.values()];
}

/**
 * Removes some of the records older than 24 hours (no timer does it), but none of a
 * day whose usage is not yet counted or given up (`usage.ts`).
 */
export async function pruneRecords(
  storage: DurableObjectStorage,
  now: number,
): Promise<void> {
  const oldest = await storage.list<JobRecord>({ prefix: recordPrefix, limit: pruned });
  const old = [...oldest].filter(([, record]) => record.endedAt < now - recordAge);
  // Read whenever there are records, so that history adds no row of its own.
  const counted = oldest.size > 0
    ? await storage.get<string>(countedKey)
    : undefined;
  for (const [key, record] of old) {
    // Records sort by their end, so every later one is of an uncounted day too.
    if (counted !== undefined && dayOf(record.endedAt) > counted) {
      return;
    }
    await storage.delete(key);
  }
}

/** Who reads `/status`: the user of the asking host, and whether they are the admin. */
export interface Viewer {
  userId: number;
  admin: boolean;
}

/**
 * The body of `GET /status`: hosts with job counts and busy counts, the queue's
 * counts, each of its jobs with its host and waiting reason, the records of the 24
 * hours before `now()` and the diagnostics of the repositories' offline limits. The
 * admin gets all of it. Another user gets their own hosts and the counts of those, the
 * jobs and diagnostics of the repositories they registered (R5.43) and the records of
 * what their hosts ran (R5.60).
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
  // The registrants of every job's repository say whose jobs the reader sees, without
  // reading the reader's other registrations.
  const visible = ({ repo }: { repo: string }) =>
    admin || registrants.get(repo.toLowerCase())?.has(userId) === true;
  const online = connected.filter((host) => admin || host.userId === userId);
  const { slots, shared, providers, verification } = slotCounts(queue, online);
  const listed = await listHosts(storage, admin ? undefined : userId);
  const hosts = listed.map((host) => {
    const view = online.find((item) => item.id === host.id);
    // A host that is offline or takes only stages has no job count to give.
    const total = view === undefined || stagesOnly(view) ? 0 : view.station.jobs;
    const running = queue.filter((job) => job.host === host.id);
    const agents = running.filter((job) => job.provider !== undefined).length;
    return {
      name: host.name,
      login: host.login,
      online: view !== undefined,
      slots: Object.fromEntries(view?.slots ?? []),
      verification: view?.verification ?? 0,
      shared: { total, busy: agents },
      busy: running.length,
    };
  });
  const time = now();
  await pruneRecords(storage, time);
  const records = (await recentRecords(storage, time))
    .filter((record) => admin || record.user === userId)
    // Left out of the JSON, which drops an undefined value.
    .map((record) => ({ ...record, user: undefined }));
  // Decided over the whole queue, so that a reason does not depend on who asks.
  const suspended = (await storage.get(suspendedKey)) !== undefined;
  const items = jobItems(queue, connected, registrants, suspended);
  const jobs = items.filter(visible);
  const running = jobs.filter((job) => job.state === "running").length;
  const diagnostics = await limitDiagnostics(storage, { userId, admin });
  const totals = { slots, shared, providers, verification };
  const counted = { ...totals, queued: jobs.length - running, running };
  return { hosts, ...counted, jobs, records, diagnostics };
}
