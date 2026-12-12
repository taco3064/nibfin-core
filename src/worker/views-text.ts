// The counts and the short text of the MCP views (Proposal R9.1, R14.3). The text
// holds counts and codes only, never an Issue's own words.
import { type JobOutcome, outcomeOf } from "./job-outcome.ts";
import type { OpError } from "./view-errors.ts";
import type { hostsView, Listed, Status } from "./views.ts";

/** Whether the Issue waits for the user: `pause`, or `pending` not being repaired. */
const needsYou = ({ issue }: Listed) =>
  issue.pause || (issue.pending && issue.repair?.state !== "repairing");

export function issueCounts(issues: readonly Listed[]) {
  const staged = (stage: string) => issues.filter((item) => item.stage === stage).length;
  return {
    open: issues.length,
    stages: {
      shape: staged("shape"),
      deliver: staged("deliver"),
      done: staged("done"),
    },
    needs_you: issues.filter(needsYou).length,
    repairing: issues.filter(({ issue }) => issue.repair?.state === "repairing").length,
  };
}

/** The latest conclusions; not `complete` when some Issue or its jobs were not read. */
export function runCounts(issues: readonly Listed[], truncated: boolean) {
  const ran = (run: string) => issues.filter((item) => item.latestRun === run).length;
  return {
    running: ran("running"),
    succeeded: ran("succeeded"),
    failed: ran("failed"),
    stopped: ran("stopped"),
    complete: !truncated && issues.every((item) => item.latestRun !== null),
  };
}

/**
 * The concurrent and busy jobs of the user's own online stations. A station serving
 * several installations is one: its job count once, its busy jobs from each.
 */
export function ownStations(statuses: readonly Status[], login: string) {
  const found = new Map<string, { total: number; busy: number }>();
  for (const host of statuses.flatMap((status) => status.hosts)) {
    if (host.online && host.login.toLowerCase() === login.toLowerCase()) {
      const known = found.get(host.name) ?? { total: 0, busy: 0 };
      found.set(host.name, {
        total: Math.max(known.total, host.shared.total),
        busy: known.busy + host.shared.busy,
      });
    }
  }
  const stations = [...found.values()];
  return {
    total: stations.reduce((sum, { total }) => sum + total, 0),
    busy: stations.reduce((sum, { busy }) => sum + busy, 0),
  };
}

/** One line naming each part that was not read and why. */
export function notRead(parts: [string, OpError | undefined][]): string[] {
  const named = new Set(parts
    .filter((part) => part[1] !== undefined)
    .map(([name, error]) => `${name} (${error!.code})`));
  return named.size === 0 ? [] : [`not read: ${[...named].join(", ")}`];
}

export const issueParts = (issues: readonly Listed[]) =>
  issues.flatMap(({ issue }): [string, OpError | undefined][] =>
    [["pending state", issue.pendingCommentError], ["jobs", issue.jobsError]]);

export function issueLines(
  counts: ReturnType<typeof issueCounts>,
  runs: ReturnType<typeof runCounts>,
  truncated: boolean,
): string[] {
  const { open, stages, needs_you: needs, repairing } = counts;
  return [
    `${open} open Issues${truncated ? " listed (more exist)" : ""}: shape ` +
      `${stages.shape}, deliver ${stages.deliver}, done ${stages.done}.`,
    `Needs you: ${needs}; repairing: ${repairing}.`,
    `Latest Nibfin runs: ${runs.running} running, ${runs.succeeded} succeeded, ` +
      `${runs.failed} failed, ${runs.stopped} stopped (Issue closed)` +
      `${runs.complete ? "" : " (not all read)"}.`,
  ];
}

export function hostsText(report: Awaited<ReturnType<typeof hostsView>>): string {
  if (!("queue" in report)) {
    return [
      `Stations of ${report.owner}.`,
      ...notRead([
        ["status", report.statusError],
        ["repositories", report.reposError],
      ]),
    ].join("\n");
  }
  const { owner, queue, records } = report;
  const ended = (outcome: JobOutcome) =>
    records.filter((record) => outcomeOf(record.result) === outcome).length;
  return [
    `Stations of ${owner}: ${queue.hostsOnline} of ${queue.hostsTotal} online, ` +
      `${queue.shared.busy} of ${queue.shared.total} concurrent jobs busy.`,
    `Queue: ${queue.queued} queued, ${queue.running} running.`,
    `Finished in 24 h: ${ended("succeeded")} succeeded, ${ended("failed")} failed, ` +
      `${ended("stopped")} stopped (Issue closed).`,
    ...notRead([
      ...records.map((record): [string, OpError | undefined] =>
        ["Issue states", record.issueStateError]),
      ["repositories", report.reposError],
    ]),
  ].join("\n");
}
