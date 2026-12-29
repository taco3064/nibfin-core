// The queued and running jobs as `GET /status` lists them (R5.43), each with the reason
// it is not progressing. The reasons come from the walk over the queue that decides what
// starts (`queue.ts`), so the list and the dispatch cannot disagree.
import { nameOfHost } from "./hosts.ts";
import {
  decide,
  type HostView,
  isStarted,
  type Job,
  type Registrants,
  subjectFields,
} from "./queue.ts";
import { stationWaits } from "./station-waits.ts";

/**
 * Every job in arrival order, given the connected `hosts`, who registered the queued
 * jobs' repositories and whether the installation is suspended. Each item is built
 * field by field, so nothing else a job holds, such as its id, host id, Assignee,
 * title or writers, can reach the answer. The fields are documented in `README.md`.
 */
export function jobItems(
  jobs: readonly Job[],
  hosts: readonly HostView[],
  registrants: Registrants,
  suspended: boolean,
) {
  const waits = stationWaits(jobs, hosts);
  return decide(jobs, hosts, registrants).map(({ job, start, waiting }) => {
    const { repo, subject, stage } = job;
    // Already sent to its station, so a suspension does not change its reason. The
    // station is not named in `host`, which readers take for a running job.
    if (waits.has(job.id)) {
      return {
        repo,
        ...subjectFields(subject),
        stage,
        state: "queued",
        station: nameOfHost(job.host!),
        waiting: "STATION_FULL" as const,
      };
    }
    const running = isStarted(job);
    const next = start === undefined ? waiting : "NEXT_EVENT" as const;
    // Dispatch starts nothing of a suspended installation, whatever else holds.
    const reason = suspended && !running ? "INSTALLATION_SUSPENDED" as const : next;
    return {
      repo,
      ...subjectFields(subject),
      stage,
      state: running ? "running" : "queued",
      // A started job always names its host. The name comes from the id, because the
      // host's record can be gone after an interrupted revoke.
      ...(running
        ? { host: nameOfHost(job.host!), online: waiting !== "HOST_OFFLINE" }
        : {}),
      ...(reason === undefined ? {} : { waiting: reason }),
    };
  });
}
