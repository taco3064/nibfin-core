// An Issue as the person and repo views answer it (Proposal R14.40). The view itself
// keeps every finished job and blocker, which the counts and the edges are made from;
// only the answer is cut. The functions return copies.
import type { ViewIssue } from "./views.ts";

export const isOpenBlocker = (blocker: ViewIssue["blockedBy"][number]) =>
  blocker.state === "OPEN";

/**
 * The newest job of a newest-first list that says how the Issue's work went. A `route`
 * job ending `success` only chooses the next step, so it must not hide an earlier result.
 */
export const newestResultJob = <T extends { stage: string; result: string }>(
  jobs: readonly T[],
) => jobs.find((job) => job.stage !== "route" || job.result !== "success");

/**
 * The Issue with only its newest finished job (see `newestResultJob`): `jobs` is newest
 * first, and stays absent when the jobs were not read.
 */
export const withNewestJob = (issue: ViewIssue): ViewIssue => {
  if (issue.jobs === undefined) {
    return issue;
  }
  const newest = newestResultJob(issue.jobs);
  return { ...issue, jobs: newest === undefined ? [] : [newest] };
};

/** The Issue of the person view, which also lists only its open blockers. */
export const personIssue = (issue: ViewIssue): ViewIssue =>
  ({ ...withNewestJob(issue), blockedBy: issue.blockedBy.filter(isOpenBlocker) });
