// How far an unfinished host command has come, worked out each time it is read, as no
// timer marks it (Proposal R14.15, R1.15). "Unanswered" is not stored and not final: a
// later pickup or result is still accepted.
import type { CommandRecord } from "./host-commands.ts";

/** How long a command may wait for its pickup before it counts as unanswered. */
export const unansweredAfterMs = 2 * 60 * 1000;

export const unansweredAfter = `${unansweredAfterMs / 60_000} minutes`;

export type Progress = "sent" | "running" | "queued" | "unanswered" | "unknown";

const messages: Record<Progress, string> = {
  sent: "The command was sent and the station has not picked it up yet.",
  running: "The station picked the command up at the time in picked_up_at and is " +
    "running it.",
  queued: "The station is still running another command. This one waits for its turn " +
    "and is not unanswered.",
  unanswered: `The station has not picked the command up within ${unansweredAfter}. ` +
    "Likely causes: the relay on the station is not installed or has stopped, or the " +
    "station is offline. A later pickup or result is still accepted.",
  unknown: "Nibfin cannot tell whether the station picked the command up. This does " +
    "not mean that the relay is broken.",
};

type Times = Pick<
  CommandRecord,
  "createdAt" | "reportsStarts" | "startedAt" | "freeSince"
>;

/** The first case that holds; `others` are the host's other pending commands. */
function progressOf(record: Times, others: readonly Times[], now: number): Progress {
  if (record.startedAt !== undefined) {
    return "running";
  }
  if (record.reportsStarts !== true) {
    return "unknown";
  }
  if (others.some((other) => other.startedAt !== undefined)) {
    return "queued";
  }
  // A command that waited behind another one has waited for itself only since that ended.
  const since = Math.max(record.createdAt, record.freeSince ?? 0);
  if (now - since < unansweredAfterMs) {
    return "sent";
  }
  // One whose pickup is never reported may still be running.
  return others.some((other) => other.reportsStarts !== true) ? "unknown" : "unanswered";
}

export function commandProgress(
  record: Times,
  others: readonly Times[],
  now: number,
): { progress: Progress; message: string } {
  const progress = progressOf(record, others, now);
  return { progress, message: messages[progress] };
}
