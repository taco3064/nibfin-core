// The note the status views (`view_person`, `view_repo`, `view_hosts`) add beside a job
// that waits for a place on a station. The bare waiting code can stand next to a station
// total of 0, which reads as if the job would never start. The Worker cannot tell why a
// total is 0, so another account is at most a possible reason, unless a station has said
// that it shares its places; which account is never named.
import type { LiveJob } from "./views.ts";

/** What each code of a job that waits for a place says, in the note's order. */
const codeNotes = {
  NO_FREE_SLOT: "A job with `NO_FREE_SLOT` starts by itself when a place becomes " +
    "free on a connected station that may run it.",
  STATION_FULL: "A job with `STATION_FULL` was sent to the station named in " +
    "`station`, which has no free place for it now; it starts there by itself when a " +
    "place becomes free.",
};

const counts = "A station's total counts only the places that this account's jobs " +
  "use or could take now";

const check = "If it stays 0 while the station does no other work, check the " +
  "station with `gh nibfin status`.";

/**
 * Why a total can be 0, by whether the answer's stations share their places. A station
 * that has not said leaves another account a possibility.
 */
function totalNote(sharesPlaces: boolean | undefined): string {
  if (sharesPlaces === undefined) {
    return `${counts}, so it can be 0 while the station works for another account ` +
      `it also serves. ${check}`;
  }
  return sharesPlaces
    ? "At least one online station shares its places with another account. " +
      `${counts}, so it can be 0 while a shared station works for another account. ` +
      check
    : `${counts}. ${check}`;
}

/** The note to spread into an answer that lists `jobs`; no field without need. */
export function waitingNoteOf(
  jobs: readonly LiveJob[] | undefined,
  sharesPlaces?: boolean,
): { waitingNote?: string } {
  const notes = Object.entries(codeNotes).flatMap(([code, note]) =>
    jobs?.some((job) => job.waiting === code) ? [note] : []);
  return notes.length === 0
    ? {}
    : { waitingNote: [...notes, totalNote(sharesPlaces)].join(" ") };
}
