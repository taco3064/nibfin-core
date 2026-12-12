// The usage object: one more object of the `QUEUE` namespace, named `usage`, which
// holds every installation's daily counts and the daily totals over all of them
// (Proposal R2.16). It stores only numbers, keyed by day and installation id. An
// installation's counts are kept 400 days, also after its removal; the totals are
// never deleted. Only the Worker reaches it: installation objects send it counts and
// the entry asks it for the Owner.
import type {
  DurableObjectNamespace,
  DurableObjectStorage,
  DurableObjectStub,
} from "cloudflare:workers";
import { json, log, WorkerError } from "./http.ts";
import {
  countKey,
  countRange,
  expiredKey,
  totalKey,
  totalRange,
} from "./keys.ts";
import { addDays, dayOf, type UsageCount } from "./usage-days.ts";

/** The days an installation's count is kept (R2.16). */
const retentionDays = 400;

export function usageObject(namespace: DurableObjectNamespace): DurableObjectStub {
  return namespace.get(namespace.idFromName("usage"));
}

/** `total` with an installation's earlier count `old` replaced by `next`. */
function adjusted(
  total: UsageCount | undefined,
  old: UsageCount | undefined,
  next: UsageCount,
): UsageCount {
  const sum = (field: (count: UsageCount) => number) =>
    (total === undefined ? 0 : field(total)) + field(next) -
    (old === undefined ? 0 : field(old));
  const names = new Set([total, old, next].flatMap((count) =>
    Object.keys(count?.stages ?? {})));
  const stages = [...names]
    .map((name) => [name, sum((count) => count.stages[name] ?? 0)] as const)
    .filter(([, runs]) => runs !== 0);
  return {
    jobs: sum((count) => count.jobs),
    stages: Object.fromEntries(stages),
    succeeded: sum((count) => count.succeeded),
    failed: sum((count) => count.failed),
    issueClosed: sum((count) => count.issueClosed ?? 0),
    repos: sum((count) => count.repos),
    hosts: sum((count) => count.hosts),
  };
}

/**
 * Deletes every installation's counts of each day that has passed the retention since
 * the last one deleted. The first count written on a day does it, so no timer is needed
 * (R1.15), and it also expires the counts of removed installations.
 */
async function expire(storage: DurableObjectStorage, today: string): Promise<void> {
  const through = addDays(today, -retentionDays);
  let last = await storage.get<string>(expiredKey);
  if (last === undefined) {
    // No count older than this can exist.
    await storage.put(expiredKey, through);
    return;
  }
  while (last < through) {
    const day: string = addDays(last, 1);
    const found = await storage.list(countRange(day, day));
    // Issued without an `await` between them, so storage applies all or none.
    await Promise.all([
      ...[...found.keys()].map((key) => storage.delete(key)),
      storage.put(expiredKey, day),
    ]);
    last = day;
  }
}

/** Stores one day's count of an installation; sending it again changes nothing. */
async function store(
  storage: DurableObjectStorage,
  installation: number,
  day: string,
  count: UsageCount,
): Promise<void> {
  const key = countKey(day, installation);
  const old = await storage.get<UsageCount>(key);
  const total = await storage.get<UsageCount>(totalKey(day));
  // Issued without an `await` between them, so storage applies all or none.
  await Promise.all([
    storage.put(key, count),
    storage.put(totalKey(day), adjusted(total, old, count)),
  ]);
}

/** A stored count as answered; one stored without `issueClosed` has none. */
const whole = (count: UsageCount) =>
  ({ ...count, issueClosed: count.issueClosed ?? 0 });

/** The totals and counts of the days `from` to `to`. */
async function read(storage: DurableObjectStorage, from: string, to: string) {
  const totals = await storage.list<UsageCount>(totalRange(from, to));
  const counts = await storage.list<UsageCount>(countRange(from, to));
  return {
    from,
    to,
    totals: [...totals]
      .map(([key, total]) => ({ day: key.split(":")[1], ...whole(total) })),
    counts: [...counts]
      .map(([key, count]) => {
        const [, day, installation] = key.split(":");
        return { day, installation: Number(installation), ...whole(count) };
      })
      .sort((a, b) => a.day.localeCompare(b.day) || a.installation - b.installation),
  };
}

/**
 * The usage object's two requests: `POST /usage/days` with one count of an
 * installation, and `GET /usage/days?from=&to=`.
 */
export async function usageRoute(
  storage: DurableObjectStorage,
  request: Request,
  now: number,
): Promise<Response> {
  const { pathname, searchParams } = new URL(request.url);
  if (pathname === "/usage/days" && request.method === "GET") {
    const [from, to] = [searchParams.get("from")!, searchParams.get("to")!];
    return json(200, await read(storage, from, to));
  }
  if (pathname !== "/usage/days" || request.method !== "POST") {
    throw new WorkerError(404, "NOT_FOUND", "No such endpoint");
  }
  const { installation, day, count } = await request.json() as {
    installation: number;
    day: string;
    count: UsageCount;
  };
  const today = dayOf(now);
  if (day <= addDays(today, -retentionDays)) {
    log("USAGE_DAY_EXPIRED", { installation, day });
  } else {
    await store(storage, installation, day, count);
  }
  await expire(storage, today);
  return json(200, { state: "counted" });
}
