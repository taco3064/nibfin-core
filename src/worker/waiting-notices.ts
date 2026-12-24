// What the Nibfin Worker tells each connected host about the jobs that wait for one of
// its places. A host that serves several installations gives its places in turn, and
// without this it would not know of a job that was never sent to it.
import {
  decide,
  eligible,
  type HostView,
  isLight,
  isStarted,
  type Job,
  type Registrants,
} from "./queue.ts";

/** Whether a job waits for an agent place and for a verification place of one host. */
export interface WaitingNotice {
  agent: boolean;
  verification: boolean;
}

export const nothingWaits: WaitingNotice = { agent: false, verification: false };

/** The kind of place `job` takes; a light job takes none. */
function placeOf({ stage, verifyStage }: Job): keyof WaitingNotice | undefined {
  if (verifyStage !== undefined) {
    return "verification";
  }
  return isLight(stage) ? undefined : "agent";
}

/**
 * The notice of each of the connected `hosts`, by host id. A kind is true when a job
 * that the host may run waits only for a free place. It is false while the queue rules
 * still plan a start of that kind on the host, which offers it the place already, and
 * while a job of that kind started on it is held back (`away`): the host may not know
 * that job, so it could not use a place kept for another.
 */
export function waitingNotices(
  jobs: readonly Job[],
  hosts: readonly HostView[],
  registrants: Registrants,
): Map<string, WaitingNotice> {
  const notices = new Map(hosts.map(({ id }) => [id, { ...nothingWaits }]));
  const decisions = decide(jobs, hosts, registrants);
  for (const { job, waiting } of decisions) {
    const place = placeOf(job);
    if (waiting !== "NO_FREE_SLOT" || place === undefined) {
      continue;
    }
    for (const host of hosts.filter((each) => eligible(job, each, registrants))) {
      notices.get(host.id)![place] = true;
    }
  }
  for (const { job, start } of decisions) {
    const place = placeOf(job);
    const held = isStarted(job) && job.away !== undefined;
    const notice = notices.get((held ? job.host : start?.host) ?? "");
    if (place !== undefined && notice !== undefined) {
      notice[place] = false;
    }
  }
  return notices;
}
