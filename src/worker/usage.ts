// One installation's side of the daily usage counts (Proposal R2.16). A day is counted
// from the job records the Worker keeps anyway, so no row is written for each job, and
// the numbers are sent to the usage object (`usage-store.ts`). No timer does it
// (R1.15): the installation's next request counts the days that ended, and its removal
// counts what is left. `meta:counted` holds the last day that is settled, which means
// counted or dropped; the records of a later day are not pruned.
import type { DurableObjectStorage } from "cloudflare:workers";
import { isQuotaError, log, quotaCode } from "./http.ts";
import { outcomeOf } from "./job-outcome.ts";
import { countedKey, recordsBetween } from "./keys.ts";
import type { JobRecord } from "./queue.ts";
import { addDays, dayLength, dayOf, dayStart, type UsageCount } from "./usage-days.ts";

/** Sends one day's count of an installation to the usage object. */
export type SendCount = (
  installation: number,
  day: string,
  count: UsageCount,
) => Promise<Response>;

/** The numbers of one day's records; nothing else of them leaves this function. */
export function dayCount(records: Iterable<JobRecord>): UsageCount {
  const stages: Record<string, number> = {};
  const repos = new Set<string>();
  const hosts = new Set<string>();
  let jobs = 0;
  const ended = { succeeded: 0, stopped: 0, failed: 0 };
  for (const { stage, result, repo, user, host } of records) {
    jobs += 1;
    stages[stage] = (stages[stage] ?? 0) + 1;
    ended[outcomeOf(result)] += 1;
    repos.add(repo.toLowerCase());
    hosts.add(`${user}:${host}`);
  }
  const { succeeded, failed, stopped: issueClosed } = ended;
  return {
    jobs,
    stages,
    succeeded,
    failed,
    issueClosed,
    repos: repos.size,
    hosts: hosts.size,
  };
}

/**
 * When a day that cannot be sent is given up, so that its records are not kept for
 * ever (R2.12): 48 hours after it started. Time alone drops nothing; only a send that
 * fails from then on does.
 */
const deadline = (day: string) => dayStart(day) + 2 * dayLength;

/** The first day with a record at `since` or later and before `until`. */
async function firstDay(
  storage: DurableObjectStorage,
  since: string,
  until?: string,
): Promise<string | undefined> {
  const range = recordsBetween(
    dayStart(since), until === undefined ? undefined : dayStart(until));
  const found = await storage.list<JobRecord>({ ...range, limit: 1 });
  const [record] = found.values();
  return record === undefined ? undefined : dayOf(record.endedAt);
}

const errorCode = (error: unknown) =>
  isQuotaError(error) ? quotaCode : "WORKER_FAILED";

/** The counting of one installation; one instance serves its object. */
export class Usage {
  private readonly send: SendCount;
  /** The count in flight; only one runs at a time. */
  private running: Promise<void> | undefined;
  /** The day on which nothing was found left to count, so it is not asked again. */
  private checked: string | undefined;

  constructor(send: SendCount) {
    this.send = send;
  }

  /**
   * Counts every unsettled day before today, oldest first, for the caller to run in
   * the background. A day that cannot be sent stops the run until a later request, or
   * is dropped once past its deadline. It never fails.
   */
  later(
    storage: DurableObjectStorage,
    installation: number,
    now: number,
  ): Promise<void> {
    return this.running ?? this.start(() => this.settle(storage, installation, now));
  }

  /**
   * Sends the count of every unsettled day, today included, before the installation is
   * removed. Removal goes on whether or not the sends succeed (R2.14).
   */
  async flush(
    storage: DurableObjectStorage,
    installation: number,
    now: number,
  ): Promise<void> {
    while (this.running !== undefined) {
      await this.running;
    }
    await this.start(() => this.sendAll(storage, installation, now));
  }

  private start(work: () => Promise<void>): Promise<void> {
    const run = work()
      .catch((error: unknown) => {
        log("USAGE_COUNT_FAILED", { error: errorCode(error) });
      })
      .finally(() => {
        this.running = undefined;
      });
    this.running = run;
    return run;
  }

  /** Whether the usage object stored the count of `day`. */
  private async sendDay(
    storage: DurableObjectStorage,
    installation: number,
    day: string,
  ): Promise<boolean> {
    const range = recordsBetween(dayStart(day), dayStart(addDays(day, 1)));
    const records = await storage.list<JobRecord>(range);
    // Removed meanwhile: an empty count would replace the one already sent.
    if (records.size === 0) {
      return false;
    }
    let error: string;
    try {
      const answer = await this.send(installation, day, dayCount(records.values()));
      if (answer.ok) {
        return true;
      }
      error = `HTTP_${answer.status}`;
    } catch (thrown) {
      error = errorCode(thrown);
    }
    log("USAGE_COUNT_FAILED", { installation, day, error });
    return false;
  }

  private async settle(
    storage: DurableObjectStorage,
    installation: number,
    now: number,
  ): Promise<void> {
    const today = dayOf(now);
    while (this.checked !== today) {
      const counted = await storage.get<string>(countedKey);
      // No record was written yet.
      if (counted === undefined) {
        return;
      }
      const next = addDays(counted, 1);
      const day = next < today ? await firstDay(storage, next, today) : undefined;
      if (day === undefined) {
        this.checked = today;
        return;
      }
      if (!(await this.sendDay(storage, installation, day))) {
        if (now < deadline(day)) {
          return;
        }
        log("USAGE_DAY_DROPPED", { installation, day });
      }
      await storage.put(countedKey, day);
    }
  }

  private async sendAll(
    storage: DurableObjectStorage,
    installation: number,
    now: number,
  ): Promise<void> {
    const counted = await storage.get<string>(countedKey);
    if (counted === undefined) {
      return;
    }
    const today = dayOf(now);
    let since = addDays(counted, 1);
    while (since <= today) {
      const day = await firstDay(storage, since);
      if (day === undefined) {
        return;
      }
      await this.sendDay(storage, installation, day);
      since = addDays(day, 1);
    }
  }
}
