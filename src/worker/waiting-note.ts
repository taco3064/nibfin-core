// The note the status views (`view_person`, `view_repo`, `view_hosts`) add beside a job
// that waits for a place on a station. The bare waiting code can stand next to a station
// total of 0, which reads as if the job would never start. The Worker cannot tell why a
// total is 0, so another account is named only as a possibility, never which one.
import type { LiveJob } from "./views.ts";

const waitingNote = "A job with `NO_FREE_SLOT` starts by itself when a place becomes " +
  "free on a connected station that may run it. A station's total counts only the " +
  "places that this account's jobs use or could take now, so it can be 0 while the " +
  "station works for another account it also serves. If it stays 0 while the station " +
  "does no other work, check the station with `gh nibfin status`.";

/** `waitingNote` to spread into an answer that lists `jobs`; no field without need. */
export const waitingNoteOf = (
  jobs: readonly LiveJob[] | undefined,
): { waitingNote?: string } =>
  jobs?.some((job) => job.waiting === "NO_FREE_SLOT") ? { waitingNote } : {};
