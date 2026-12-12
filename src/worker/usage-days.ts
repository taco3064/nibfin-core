// What a daily usage count holds, and the UTC days counts are kept by (Proposal R2.16).
// A count is numbers only: no repository, host, user or Issue is named in it.

export interface UsageCount {
  /** The runs that ended with a record that day. */
  jobs: number;
  /** Those runs by stage. */
  stages: Record<string, number>;
  succeeded: number;
  failed: number;
  /**
   * The runs that stopped because their Issue was closed (`ISSUE_CLOSED`), which are
   * in neither `succeeded` nor `failed`. A count stored without it has none.
   */
  issueClosed?: number;
  /** The distinct repositories of those runs. */
  repos: number;
  /** The distinct hosts of those runs. */
  hosts: number;
}

export const dayLength = 24 * 60 * 60 * 1000;

/** The UTC day of a time, as `YYYY-MM-DD`; days sort as text. */
export const dayOf = (at: number) => new Date(at).toISOString().slice(0, 10);

/** When a UTC day starts. */
export const dayStart = (day: string) => Date.parse(`${day}T00:00:00Z`);

export const addDays = (day: string, days: number) =>
  dayOf(dayStart(day) + days * dayLength);
