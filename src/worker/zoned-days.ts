// Calendar days in an IANA time zone, worked out with the platform's
// `Intl.DateTimeFormat`. A date is `YYYY-MM-DD`; an instant is in milliseconds since the
// epoch.
import { WorkerError } from "./http.ts";

export const dayMs = 86_400_000;

/** The canonical name of the zone `name`, or `UTC` without one. */
export function zoneOf(name?: string): string {
  if (name === undefined) {
    return "UTC";
  }
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: name })
      .resolvedOptions().timeZone;
  } catch {
    // The constructor refuses a name it does not know.
    const message = "`time_zone` must be an IANA time zone, as `Asia/Taipei`";
    throw new WorkerError(400, "INVALID_ARGUMENT", message);
  }
}

/** What a clock in `zone` shows at the instant `ms`, read as if it were UTC. */
function wallTime(ms: number, zone: string): number {
  const format = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
  });
  const parts = Object.fromEntries(
    format.formatToParts(ms).map(({ type, value }) => [type, Number(value)]));
  const { year, month, day, hour, minute, second } = parts;
  const wall = new Date(0);
  wall.setUTCFullYear(year, month - 1, day);
  return wall.setUTCHours(hour, minute, second, 0);
}

/** The local date of the instant `ms` in `zone`. */
export function dateOf(ms: number, zone: string): string {
  return new Date(wallTime(ms, zone)).toISOString().slice(0, 10);
}

/** The date `days` calendar days after `date`, or before it when negative. */
export function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * dayMs)
    .toISOString().slice(0, 10);
}

/**
 * The first instant of the local date `date` in `zone`. Midnight may not exist there or
 * may come twice when the clocks change, so it is tried with the offset of the day
 * before, of the day itself and of the day after, and the earliest instant that is not
 * still on an earlier date is the answer.
 */
export function startOf(date: string, zone: string): number {
  const midnight = Date.parse(`${date}T00:00:00Z`);
  const candidates = [-dayMs, 0, dayMs]
    .map((shift) => midnight + shift)
    .map((at) => midnight - (wallTime(at, zone) - at))
    .sort((a, b) => a - b);
  // The last candidate is never earlier than the date, so one is always found.
  return candidates.find((at) => dateOf(at, zone) >= date) as number;
}
