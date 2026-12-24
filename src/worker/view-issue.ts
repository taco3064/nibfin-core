// An Issue as the person and repo views answer it (Proposal R14.40). The view itself
// keeps every finished job and blocker, which the counts and the edges are made from;
// only the answer is cut. The functions return copies.
import type { ViewIssue } from "./views.ts";

export const isOpenBlocker = (blocker: ViewIssue["blockedBy"][number]) =>
  blocker.state === "OPEN";

/**
 * The Issue with only its newest finished job: `jobs` is newest first, and stays absent
 * when the jobs were not read.
 */
export const withNewestJob = (issue: ViewIssue): ViewIssue =>
  issue.jobs === undefined ? issue : { ...issue, jobs: issue.jobs.slice(0, 1) };

/** The Issue of the person view, which also lists only its open blockers. */
export const personIssue = (issue: ViewIssue): ViewIssue =>
  ({ ...withNewestJob(issue), blockedBy: issue.blockedBy.filter(isOpenBlocker) });
