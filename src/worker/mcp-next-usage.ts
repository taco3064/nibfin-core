// The usage signals of `next_steps`: what a repository's usage records over the last 7
// days add up to (a tally that a later part of an answer goes on with), the thresholds
// that turn a tally into an action, the position and rank of each action, and the read
// of one part of the usage.
import { tokenColumns } from "../agent/token-counts.ts";
import { type Entry, stageOrder } from "../stages/usage-record.ts";
import { WorkerError } from "./http.ts";
import type { ToolContext } from "./mcp-tools.ts";
import type { Stage } from "./queue.ts";
import { OutOfRoom } from "./subrequests.ts";
import { type CountedIssue, type Position, readRepoUsage } from "./token-usage-read.ts";
import { signedReader } from "./usage-reader.ts";
import { claudeCodeStep } from "./user-steps.ts";
import { type OpError, unread } from "./view-errors.ts";

const day = 24 * 60 * 60_000;
export const usageWindow = 7 * day;
/** Subrequests that must be left to start reading a repository's usage. */
export const minSignalRoom = 10;
/** The most stage-and-role keys a usage tally holds. */
export const maxKeys = 30;

// The thresholds of the usage signals, over the last 7 days.
/** The same stage and role retried on at least this many Issues. */
export const repeatIssues = 3;
/** Retry tokens are at least this share of all tokens, with at least `retryRuns`. */
const retryShare = 0.3;
const retryRuns = 5;
/** One stage holds at least this share of the tokens. */
const costShare = 0.6;

/** The stages whose role skill can be extended through the settings. */
const extendable: readonly string[] = ["scope", "shape", "deliver", "repair"];

/** The position of each check; the smaller, the more important. */
export const ranks = {
  start: 1,
  install: 1,
  cover: 2,
  init: 3,
  station: 4,
  pending: 5,
  /** Work only the user can do, ready now: after the Issues that wait for an answer. */
  manual: 6,
  /**
   * After the waiting and manual Issues: a product spec may be kept outside Nibfin, so
   * this suggestion can be skipped.
   */
  proposal: 7,
  /** A repository GitHub does not find: less urgent than any Issue that waits. */
  missing: 8,
  repeat: 9,
  retries: 10,
  cost: 11,
} as const;

type Kind = keyof typeof ranks;

export interface Action {
  kind: Kind;
  rank: number;
  repo?: string;
  account?: string;
  reason: string;
  draft: string;
}

export interface Unchecked {
  repo?: string;
  account?: string;
  check: string;
  code: string;
  message: string;
}

/** What a usage read adds up over the pages it goes through. */
export interface Tally {
  /** Per stage, only those that ran. */
  stages: Record<string, { tokens: number; runs: number; retries: number }>;
  retryTokens: number;
  /**
   * Per `<stage>/<role>`: its retries, and up to `repeatIssues` numbers of Issues that
   * had some.
   */
  lists: Record<string, { issues: number[]; retries: number }>;
  /** Some usage was left out of the tally: unreadable records, or too many roles. */
  gap: boolean;
}

export interface Signals {
  repo: string;
  since: string;
  until: string;
  from: Position;
  tally: Tally;
}

export const emptyTally = (): Tally =>
  ({ stages: {}, retryTokens: 0, lists: {}, gap: false });

const sumOf = (entry: Entry["total"]) =>
  tokenColumns.reduce((sum, column) => sum + (entry[column] ?? 0), 0);

/** `tally` with the usage of `issues` added; the tally given is not changed. */
function added(tally: Tally, issues: readonly CountedIssue[], gap: boolean): Tally {
  const next: Tally = structuredClone(tally);
  next.gap ||= gap;
  for (const { number, entries } of issues) {
    for (const entry of entries) {
      const stage = (next.stages[entry.stage] ??= { tokens: 0, runs: 0, retries: 0 });
      stage.tokens += sumOf(entry.total);
      stage.runs += entry.runs;
      stage.retries += entry.retries;
      next.retryTokens += sumOf(entry.retry);
      if (entry.retries > 0) {
        const key = `${entry.stage}/${entry.role}`;
        if (next.lists[key] === undefined && Object.keys(next.lists).length >= maxKeys) {
          next.gap = true;
          continue;
        }
        const list = (next.lists[key] ??= { issues: [], retries: 0 });
        list.retries += entry.retries;
        if (list.issues.length < repeatIssues && !list.issues.includes(number)) {
          list.issues.push(number);
        }
      }
    }
  }
  return next;
}

const retriesOf = (count: number) => `${count} ${count === 1 ? "retry" : "retries"}`;

/** The signals the whole 7 days of `tally` give, in the order of their checks. */
function judged(tally: Tally, repo: string): Action[] {
  const found: Action[] = [];
  const key = Object.keys(tally.lists)
    .filter((name) => tally.lists[name].issues.length >= repeatIssues)
    .toSorted((a, b) => {
      const order = (name: string) => stageOrder.indexOf(name.split("/")[0] as Stage);
      return tally.lists[b].retries - tally.lists[a].retries ||
        order(a) - order(b) || a.localeCompare(b);
    })[0];
  if (key !== undefined) {
    const [stage, role] = key.split("/");
    // Only these stages have a role skill whose extend file the settings accept.
    const skill = extendable.includes(stage) ? stage : "matching";
    const { issues, retries } = tally.lists[key];
    const numbers = issues.toSorted((a, b) => a - b);
    const [a, b, c] = numbers.map((number) => `#${number}`);
    found.push({
      kind: "repeat",
      rank: ranks.repeat,
      repo,
      reason: `The ${stage} stage's ${role} role was retried on at least ` +
        `${repeatIssues} Issues in the last 7 days, ${retriesOf(retries)} in all, so ` +
        "the same kind of fix may be repeating and a lesson may be missing.",
      draft: claudeCodeStep({
        what: "Adding a lesson to an extend file",
        say: `Read the ${stage} retries of ${a}, ${b} and ${c} in ${repo}, and open ` +
          `a maintenance pull request that adds the lesson to the extend file of the ` +
          `${skill} role skill.`,
        maintenancePr: true,
      }),
    });
  }
  const stages = Object.entries(tally.stages);
  const tokens = stages.reduce((sum, [, item]) => sum + item.tokens, 0);
  const runs = stages.reduce((sum, [, item]) => sum + item.runs, 0);
  if (runs >= retryRuns && tokens > 0 && tally.retryTokens >= retryShare * tokens) {
    const percent = Math.round(100 * tally.retryTokens / tokens);
    const retries = retriesOf(stages.reduce((sum, [, item]) => sum + item.retries, 0));
    found.push({
      kind: "retries",
      rank: ranks.retries,
      repo,
      reason: `Retries used ${percent}% of the tokens of the last 7 days: ${retries} ` +
        "in all.",
      draft: `Say to Claude: "Look at the ${retries} in ${repo} over the last 7 days, ` +
        'and suggest what to change."',
    });
  }
  const top = stages.toSorted(([, a], [, b]) => b.tokens - a.tokens)[0];
  if (top !== undefined && tokens > 0 && top[1].tokens >= costShare * tokens) {
    const percent = Math.round(100 * top[1].tokens / tokens);
    found.push({
      kind: "cost",
      rank: ranks.cost,
      repo,
      reason: `The ${top[0]} stage used ${percent}% of the tokens of the last 7 days.`,
      draft: claudeCodeStep({
        what: "Changing `.nibfin/settings.json`",
        say: `Open a maintenance pull request in ${repo} that sets the models for ` +
          `${top[0]} in .nibfin/settings.json.`,
        maintenancePr: true,
      }),
    });
  }
  return found;
}

export function judgedOrGap(
  tally: Tally,
  repo: string,
  unchecked: Unchecked[],
): Action[] {
  if (tally.gap) {
    unchecked.push({
      repo,
      check: "signals",
      code: "USAGE_INCOMPLETE",
      message: "Some usage records could not be read or tallied, so the signals " +
        "were not judged on everything",
    });
  }
  return judged(tally, repo);
}

type SignalRead =
  | { kind: "done"; tally: Tally }
  | { kind: "more"; signals: Signals }
  | { kind: "again" }
  | { kind: "error"; error: OpError };

/** Reads the next part of a repository's usage into its tally. */
export async function readSignals(
  context: ToolContext,
  token: string,
  signals: Signals,
): Promise<SignalRead> {
  try {
    const { source, botId } = await signedReader(context, token, signals.repo);
    const period = { since: Date.parse(signals.since), until: Date.parse(signals.until) };
    const { issues, skipped, next } =
      await readRepoUsage(source, botId, period, signals.from);
    const tally = added(signals.tally, issues, skipped.unreadable.count > 0);
    return next === undefined
      ? { kind: "done", tally }
      : { kind: "more", signals: { ...signals, from: next, tally } };
  } catch (error) {
    if (
      error instanceof OutOfRoom ||
      (error instanceof WorkerError && error.code === "TRY_AGAIN")
    ) {
      return { kind: "again" };
    }
    return { kind: "error", error: unread(error) };
  }
}
