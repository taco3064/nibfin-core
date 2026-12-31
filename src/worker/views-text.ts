// The counts and the short text of the MCP views (Proposal R9.1, R14.3). The text
// holds counts and codes only, never an Issue's own words.
import { repeatedLine, repeatedOf } from "./repeated.ts";
import { sharesPlacesOf } from "./station-whole.ts";
import type { OpError } from "./view-errors.ts";
import { isOpenBlocker } from "./view-issue.ts";
import type { hostsView, Listed, Status } from "./views.ts";

/** Whether the Issue waits for the user: `pending` and not being repaired. */
const needsYou = ({ issue }: Listed) =>
  issue.pending && issue.repair?.state !== "repairing";

/** Whether the Issue is paused and not already counted as waiting for the user. */
const isPaused = (item: Listed) => item.issue.pause && !needsYou(item);

/** How many of the Issue's blockers are still open. */
export const openBlockers = ({ issue }: Listed) =>
  issue.blockedBy.filter(isOpenBlocker).length;

export function issueCounts(issues: readonly Listed[]) {
  const staged = (stage: string | null) =>
    issues.filter(({ issue }) => issue.stage === stage).length;
  return {
    open: issues.length,
    // Every stage an Issue can have, so that the counts add up to `open`.
    stages: {
      scope: staged("scope"),
      shape: staged("shape"),
      deliver: staged("deliver"),
      done: staged("done"),
      none: staged(null),
    },
    needs_you: issues.filter(needsYou).length,
    paused: issues.filter(isPaused).length,
    repairing: issues.filter(({ issue }) => issue.repair?.state === "repairing").length,
    // Issues waiting on at least one open Issue; they still count under their stage.
    blocked: issues.filter((item) => openBlockers(item) > 0).length,
    repeated: repeatedOf(issues),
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
 * The number, concurrent jobs and busy jobs of the user's own online stations, and
 * whether any of them shares its places. A station serving several installations is
 * counted once. Each installation is told only its own jobs and the places still free
 * for it, so the busy jobs are added up over the installations, and the free places,
 * which they share, are counted once: the largest number any of them was told. An
 * installation with more busy jobs than places has none free. A station's places are
 * never more than its job limit, the smallest one told, while its busy jobs stay the
 * sum, which can pass the limit for a short time.
 */
export function ownStations(statuses: readonly Status[], login: string) {
  const own = statuses.flatMap((status) => status.hosts).filter(
    (host) => host.online && host.login.toLowerCase() === login.toLowerCase());
  const found = new Map<string, { busy: number; free: number; limit: number }>();
  for (const host of own) {
    const known = found.get(host.name) ?? { busy: 0, free: 0, limit: Infinity };
    found.set(host.name, {
      busy: known.busy + host.shared.busy,
      free: Math.max(known.free, host.shared.total - host.shared.busy),
      limit: Math.min(known.limit, host.jobLimit ?? Infinity),
    });
  }
  const stations = [...found.values()];
  return {
    count: found.size,
    total: stations.reduce(
      (sum, { busy, free, limit }) => sum + Math.min(limit, busy + free), 0),
    busy: stations.reduce((sum, { busy }) => sum + busy, 0),
    ...sharesPlacesOf(own),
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
  issues: readonly Listed[],
): string[] {
  const { open, stages, needs_you: needs, paused, repairing, blocked } = counts;
  // A running Issue is not one of them, even with another job queued behind.
  const queued = issues.filter(
    ({ nextJob }) => nextJob === "queued" || nextJob === "waiting").length;
  const unread = runs.complete ? "" : " (not all read)";
  return [
    `${open} open Issues${truncated ? " listed (more exist)" : ""}: scope ` +
      `${stages.scope}, shape ${stages.shape}, deliver ${stages.deliver}, done ` +
      `${stages.done}, no stage ${stages.none}.`,
    `Needs you: ${needs}; paused: ${paused}; repairing: ${repairing}; ` +
      `blocked by an open Issue: ${blocked}.`,
    `Latest Nibfin runs: ${runs.running} running, ${runs.succeeded} succeeded, ` +
      `${runs.failed} failed, ${runs.stopped} stopped (Issue closed)` +
      `${unread}.`,
    `Issues whose next job is queued (ready to start or still waiting): ${queued}` +
      `${unread}.`,
    ...repeatedLine(counts.repeated),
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
  const { owner, queue, summary, records, recent } = report;
  return [
    `Stations of ${owner}: ${queue.hostsOnline} of ${queue.hostsTotal} online, ` +
      `${queue.shared.busy} of ${queue.shared.total} concurrent jobs busy.`,
    ...(queue.sharesPlaces === true
      ? ["At least one online station shares its places with another account, so do " +
        "not add these places up over accounts; a station's `jobLimit` is its whole " +
        "limit."]
      : []),
    `Queue: ${queue.queued} queued, ${queue.running} running.`,
    `Finished in 24 h: ${summary.success} succeeded, ${summary.failed} failed, ` +
      `${summary.ISSUE_CLOSED} stopped (Issue closed).`,
    ...notRead([
      ...[...records, ...recent].map((record): [string, OpError | undefined] =>
        ["Issue states", record.issueStateError]),
      ["repositories", report.reposError],
    ]),
  ].join("\n");
}
