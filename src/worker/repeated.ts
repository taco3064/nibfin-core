// The Issues that Deliver keeps redoing, for the person and repo views: open, not
// delivered, with repeated successful Deliver jobs among all their finished ones of the
// last 24 hours, not only the newest one that a view's answer gives. A successful job
// only ran to its end, so it may have sent the Issue back. This is a count only: it
// names no cause and does not say that the user has to act.
import type { Listed } from "./views.ts";

export function repeatedOf(issues: readonly Listed[]) {
  return issues.flatMap(({ repo, issue }) => {
    if (issue.labels.some((label) => label.toLowerCase() === "delivered")) {
      return [];
    }
    // `jobs` is newest first and absent when the jobs were not read.
    const delivers = (issue.jobs ?? []).filter(
      (job) => job.stage === "deliver" && job.result === "success");
    if (delivers.length < 2) {
      return [];
    }
    return [{
      repo,
      number: issue.number,
      url: issue.url,
      delivers: delivers.length,
      lastDeliverEndedAt: delivers[0].endedAt,
    }];
  }).sort((a, b) => b.delivers - a.delivers ||
    a.repo.toLowerCase().localeCompare(b.repo.toLowerCase()) || a.number - b.number);
}

/** One line naming each repeated Issue with its count, or none. */
export function repeatedLine(repeated: ReturnType<typeof repeatedOf>): string[] {
  const named = repeated.map(
    ({ repo, number, delivers }) => `${repo}#${number} (${delivers} times)`);
  if (named.length === 0) {
    return [];
  }
  return ["Deliver ended with success repeatedly in 24 h, not delivered: " +
    `${named.join(", ")}.`];
}
