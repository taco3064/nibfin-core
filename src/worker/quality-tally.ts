// The values the period metrics (`quality_metrics`, Proposal R14.31) have read so far,
// how they travel in the tool's cursor from one request to the next, and the blocks
// computed from them. The client carries the cursor and nothing is stored (R14.25,
// R2.12). Times are whole minutes, so a read in parts gives the same numbers as one read.
import { fnv1a } from "./fnv.ts";
import { type QualityIssue, repositoryGone } from "./quality-read.ts";
import { cursorFields, cursorOf } from "./tool-cursor.ts";
import { listingCapped } from "./tool-scope.ts";
import type { OpError } from "./view-errors.ts";
import { dateOf, datesBetween, type Period } from "./zoned-days.ts";

/** The most characters of this tool's cursor. */
export const maxQualityCursor = 16 * 1024;
const minuteMs = 60_000;

export const eventsCapped: OpError = {
  code: "ISSUE_EVENTS_CAPPED",
  message: "An Issue has more events than one read holds",
};
export const cursorCapped: OpError = {
  code: "CURSOR_CAPPED",
  message: "More was read than a cursor carries, so the read ends here",
};

/** The problems a later part cannot clear, which travel with the values. */
const carried = [listingCapped, repositoryGone];

/** One repository's values of one day. */
interface Day {
  /** The lead time of each delivered Issue. */
  leads: number[];
  /** The `pending` time of each delivered Issue that had `pending`. */
  pendings: number[];
  reopens: number;
  /** Whether a delivered Issue's `pending` events were cut. */
  cut: boolean;
}

interface RepoValues {
  /** Whether an Issue's reopen events were cut, which leaves every day in doubt. */
  reopensCut: boolean;
  /** By the day's index in `Spans`. */
  days: Map<number, Day>;
}

export interface Tally {
  repos: Map<string, RepoValues>;
  /** The carried problems found, by code. */
  codes: Map<string, OpError>;
  /** The Issues read in all parts. */
  read: number;
}

/**
 * A period and the one of the same length before it. A day's index counts the dates of
 * the period first, then those of the previous one; both may hold the same date.
 */
export interface Spans {
  from: number;
  to: number;
  previousFrom: number;
  zone: string;
  dates: string[];
  previousDates: string[];
}

export function spansOf({ from, to, zone, dates }: Period): Spans {
  const previousFrom = from - (to - from);
  const previousDates = previousFrom < from
    ? datesBetween(previousFrom, from - 1, zone)
    : [];
  return { from, to, previousFrom, zone, dates, previousDates };
}

/** The indexes of the days of the period, or of the previous one. */
export function dayIndexes(spans: Spans, previous = false): number[] {
  const { dates, previousDates } = spans;
  return previous
    ? previousDates.map((_, i) => dates.length + i)
    : dates.map((_, i) => i);
}

/** The index of the day the instant `at` counts in; `undefined` outside both periods. */
function indexOf(spans: Spans, at: number): number | undefined {
  const { from, to, previousFrom, zone, dates, previousDates } = spans;
  const current = at >= from && at <= to;
  if (!current && !(at >= previousFrom && at < from)) {
    return undefined;
  }
  const index = (current ? dates : previousDates).indexOf(dateOf(at, zone));
  return current ? index : dates.length + index;
}

export const emptyTally = (): Tally => ({ repos: new Map(), codes: new Map(), read: 0 });

/** Keeps `problem` for the later parts, when none of them could clear it. */
export function note(tally: Tally, problem: OpError): void {
  if (carried.some(({ code }) => code === problem.code)) {
    tally.codes.set(problem.code, problem);
  }
}

function valuesOf(tally: Tally, repo: string): RepoValues {
  const found = tally.repos.get(repo) ?? { reopensCut: false, days: new Map() };
  tally.repos.set(repo, found);
  return found;
}

function dayOf({ days }: RepoValues, index: number): Day {
  const found = days.get(index) ??
    { leads: [], pendings: [], reopens: 0, cut: false };
  days.set(index, found);
  return found;
}

const minutes = (ms: number) => Math.round(ms / minuteMs);

/** Adds `issue` to the days its delivery and its reopenings fall in. */
export function add(tally: Tally, spans: Spans, issue: QualityIssue): void {
  const { repo, delivered, closedAt, createdAt, pendingMs, reopenedAt } = issue;
  tally.read += 1;
  const closedOn = delivered ? indexOf(spans, closedAt!) : undefined;
  if (closedOn !== undefined) {
    const day = dayOf(valuesOf(tally, repo), closedOn);
    day.leads.push(minutes(closedAt! - createdAt));
    if (typeof pendingMs === "number") {
      day.pendings.push(minutes(pendingMs));
    }
    day.cut ||= pendingMs === undefined;
  }
  for (const at of reopenedAt) {
    const index = indexOf(spans, at);
    if (index !== undefined) {
      dayOf(valuesOf(tally, repo), index).reopens += 1;
    }
  }
  if (!issue.reopensComplete) {
    valuesOf(tally, repo).reopensCut = true;
  }
}

/** Whether any Issue's events were cut. */
export const hasCutEvents = ({ repos }: Tally) => [...repos.values()].some(
  ({ reopensCut, days }) => reopensCut || [...days.values()].some(({ cut }) => cut));

const rounded = (value: number, digits: number) =>
  Math.round(value * 10 ** digits) / 10 ** digits;

/** The median of `times` in hours, the mean of the middle two of an even count. */
function medianHours(times: number[]): number | null {
  if (times.length === 0) {
    return null;
  }
  const sorted = [...times].sort((a, b) => a - b);
  const middle = (sorted.length - 1) / 2;
  const median = (sorted[Math.floor(middle)] + sorted[Math.ceil(middle)]) / 2;
  return rounded(median / 60, 1);
}

export interface Block {
  delivered: number;
  lead_time_median_hours: number | null;
  pending_share: { numerator: number; denominator: number; value: number | null };
  pending_median_hours: number | null;
  reopens: number;
  complete: boolean;
  incomplete?: OpError[];
}

/**
 * The block of the days `indexes`, over every repository or only `repo`. Its figures
 * cover what was read; `ending` is why the read ended before it had everything.
 */
export function blockOf(
  tally: Tally,
  indexes: number[],
  ending: OpError[] = [],
  repo?: string,
): Block {
  const leads: number[] = [];
  const pendings: number[] = [];
  let reopens = 0;
  let cut = false;
  for (const [name, values] of tally.repos) {
    if (repo !== undefined && name !== repo) {
      continue;
    }
    cut ||= values.reopensCut;
    for (const index of indexes) {
      const day = values.days.get(index);
      if (day !== undefined) {
        day.leads.forEach((lead) => leads.push(lead));
        day.pendings.forEach((pending) => pendings.push(pending));
        reopens += day.reopens;
        cut ||= day.cut;
      }
    }
  }
  const problems = [...tally.codes.values(), ...ending, ...(cut ? [eventsCapped] : [])];
  const delivered = leads.length;
  return {
    delivered,
    lead_time_median_hours: medianHours(leads),
    pending_share: {
      numerator: pendings.length,
      denominator: delivered,
      value: delivered > 0 ? rounded(pendings.length / delivered, 3) : null,
    },
    pending_median_hours: medianHours(pendings),
    reopens,
    complete: problems.length === 0,
    ...(problems.length === 0 ? {} : { incomplete: problems }),
  };
}

/** The cursor that carries `fields` and `tally`, with a checksum against miscopying. */
export function qualityCursor(fields: object, tally: Tally): string {
  const data = {
    ...fields,
    n: tally.read,
    c: [...tally.codes.keys()],
    r: [...tally.repos].map(([repo, { reopensCut, days }]) => [
      repo,
      Number(reopensCut),
      [...days].map(([index, { leads, pendings, reopens, cut }]) =>
        [index, leads, pendings, reopens, Number(cut)]),
    ]),
  };
  return cursorOf({ ...data, sum: fnv1a(JSON.stringify(data)) });
}

/** The fields of the cursor `value`; `undefined` unless it came as it was made. */
export function qualityFields(value: string): Record<string, unknown> | undefined {
  const { v, sum, ...data } = cursorFields(value, maxQualityCursor) ?? {};
  return v !== undefined && sum === fnv1a(JSON.stringify(data)) ? data : undefined;
}

const isCount = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0;

const isCounts = (value: unknown): value is number[] =>
  Array.isArray(value) && value.every(isCount);

const fieldsOf = (value: unknown): unknown[] =>
  Array.isArray(value) ? value : [];

const isFlag = (value: unknown) => value === 0 || value === 1;

const repoName = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;

/**
 * The values the cursor's `fields` carry for periods of `days` days in all; `undefined`
 * when they are not such values. The checksum is no signature, so all is checked.
 */
export function tallyOf(
  { n, c, r }: Record<string, unknown>,
  days: number,
): Tally | undefined {
  if (!isCount(n) || !Array.isArray(c) || !Array.isArray(r)) {
    return undefined;
  }
  const tally = emptyTally();
  tally.read = n;
  for (const code of c) {
    const problem = carried.find((known) => known.code === code);
    if (problem === undefined) {
      return undefined;
    }
    note(tally, problem);
  }
  for (const entry of r) {
    const [repo, reopensCut, held] = fieldsOf(entry);
    if (
      typeof repo !== "string" || !repoName.test(repo) ||
      !isFlag(reopensCut) || !Array.isArray(held)
    ) {
      return undefined;
    }
    const values = valuesOf(tally, repo);
    values.reopensCut = reopensCut === 1;
    for (const day of held) {
      const [index, leads, pendings, reopens, cut] = fieldsOf(day);
      if (
        !isCount(index) || index >= days || !isCounts(leads) || !isCounts(pendings) ||
        !isCount(reopens) || !isFlag(cut)
      ) {
        return undefined;
      }
      values.days.set(index, { leads, pendings, reopens, cut: cut === 1 });
    }
  }
  return tally;
}
