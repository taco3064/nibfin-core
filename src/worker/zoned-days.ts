// Calendar days in an IANA time zone, worked out with the platform's
// `Intl.DateTimeFormat`, and the period of such days an MCP tool is asked for. A date is
// `YYYY-MM-DD`; an instant is in milliseconds since the epoch.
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

/** The days of a period whose start is not given, its last day included. */
export const defaultDays = 7;

const invalid = (message: string) => new WorkerError(400, "INVALID_ARGUMENT", message);

/** An RFC 3339 date-time with its offset, or a date alone. */
const timePattern = new RegExp(
  "^(\\d{4}-\\d{2}-\\d{2})" +
  "(T([01]\\d|2[0-3]):[0-5]\\d:[0-5]\\d(\\.\\d+)?" +
  "(Z|[+-]([01]\\d|2[0-3]):[0-5]\\d))?$",
  "i");

/**
 * The instant `value` names. A date alone is its first instant in `zone`, or with
 * `end` its last.
 */
function instant(name: string, value: string, zone: string, end: boolean): number {
  const [, date, time] = timePattern.exec(value) ?? [];
  const midnight = Date.parse(`${date}T00:00:00Z`);
  // A day its month does not have, as 30 February, does not come back as it was.
  if (Number.isNaN(midnight) || !new Date(midnight).toISOString().startsWith(date)) {
    throw invalid(`\`${name}\` must be an RFC 3339 time with its offset, or a date`);
  }
  if (time !== undefined) {
    return Date.parse(value.toUpperCase());
  }
  return end ? startOf(addDays(date, 1), zone) - 1 : startOf(date, zone);
}

/** The local dates from that of `from` to that of `to`, oldest first. */
export function datesBetween(from: number, to: number, zone: string): string[] {
  const first = dateOf(from, zone);
  const days = (Date.parse(dateOf(to, zone)) - Date.parse(first)) / dayMs + 1;
  return Array.from({ length: days }, (_, i) => addDays(first, i));
}

export interface Period {
  from: number;
  to: number;
  zone: string;
  /** The local dates of the period, oldest first. */
  dates: string[];
}

/**
 * The period `given` names, of at most `maxDays` calendar dates in its zone: `to` is
 * `now` without one, and `from` the start of the date 6 days before that of `to`.
 */
export function zonedPeriod(
  given: { from?: string; to?: string; time_zone?: string },
  now: number,
  maxDays: number,
): Period {
  const zone = zoneOf(given.time_zone);
  const to = given.to === undefined ? now : instant("to", given.to, zone, true);
  const from = given.from === undefined
    ? startOf(addDays(dateOf(to, zone), 1 - defaultDays), zone)
    : instant("from", given.from, zone, false);
  if (from > to) {
    throw invalid("`from` is after `to`");
  }
  const dates = datesBetween(from, to, zone);
  if (dates.length > maxDays) {
    const message =
      `A period covers at most ${maxDays} days; this one has ${dates.length}`;
    throw invalid(message);
  }
  return { from, to, zone, dates };
}
