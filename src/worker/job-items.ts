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

/**
 * Every job in arrival order, given the connected `hosts` and who registered the
 * queued jobs' repositories. Each item is built field by
 * field, so nothing else a job holds, such as its id, host id, Assignee or writers, can
 * reach the answer. The fields are documented in `README.md`.
 */
export function jobItems(
  jobs: readonly Job[],
  hosts: readonly HostView[],
  registrants: Registrants,
) {
  return decide(jobs, hosts, registrants).map(({ job, start, waiting }) => {
    const { repo, subject, stage } = job;
    const reason = start === undefined ? waiting : "NEXT_EVENT" as const;
    const running = isStarted(job);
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
