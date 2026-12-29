// The note the status views (`view_person`, `view_repo`, `view_hosts`) add beside a job
// that waits for a place on a station. The bare waiting code can stand next to a station
// total of 0, which reads as if the job would never start. The Worker cannot tell why a
// total is 0, so another account is named only as a possibility, never which one.
import type { LiveJob } from "./views.ts";

/** What each code of a job that waits for a place says, in the note's order. */
const codeNotes = {
  NO_FREE_SLOT: "A job with `NO_FREE_SLOT` starts by itself when a place becomes " +
    "free on a connected station that may run it.",
  STATION_FULL: "A job with `STATION_FULL` was sent to the station named in " +
    "`station`, which has no free place for it now; it starts there by itself when a " +
    "place becomes free.",
};

const totalNote = "A station's total counts only the places that this account's jobs " +
  "use or could take now, so it can be 0 while the station works for another account " +
  "it also serves. If it stays 0 while the station does no other work, check the " +
  "station with `gh nibfin status`.";

/** The note to spread into an answer that lists `jobs`; no field without need. */
export function waitingNoteOf(
  jobs: readonly LiveJob[] | undefined,
): { waitingNote?: string } {
  const notes = Object.entries(codeNotes).flatMap(([code, note]) =>
    jobs?.some((job) => job.waiting === code) ? [note] : []);
  return notes.length === 0 ? {} : { waitingNote: [...notes, totalNote].join(" ") };
}
