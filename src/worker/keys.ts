// The storage keys of the Worker's jobs, stop notices and job records, shared by every
// module that writes them.
import type { JobRecord } from "./queue.ts";

export const jobKey = (id: string) => `job:${id}`;
/** The last arrival order given to a job. */
export const seqKey = "meta:seq";
/** The prefix of a host's stop notices, one for each job it must stop. */
export const stopPrefix = (hostId: string) => `stop:${hostId}:`;
export const stopKey = (hostId: string, id: string) => `${stopPrefix(hostId)}${id}`;
export const recordKey = (record: JobRecord, id: string) =>
  `rec:${String(record.endedAt).padStart(15, "0")}:${id}`;
