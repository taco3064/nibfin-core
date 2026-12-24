// The sums of a project's token usage as `usage_summary` reads it in parts (Proposal
// R14.25), and how they travel in the tool's cursor from one request to the next. The
// client carries the cursor and nothing is stored (R2.12). Everything kept is bounded:
// rows per stage and role, one line per repository, the Issues of the top lists and a few
// URLs of skipped comments.
import { type TokenCounts, tokenColumns } from "../agent/token-counts.ts";
import { fnv1a } from "./fnv.ts";
import { isStage } from "./queue.ts";
import {
  type CountedIssue,
  maxSkippedUrls,
  noSkips,
  type Period,
  type Position,
  type Skipped,
  type Skips,
} from "./token-usage-read.ts";
import {
  amount,
  merge,
  ranked,
  shareOf,
  type Summed,
  topLists,
  usageTables,
} from "./token-usage-sum.ts";
import { cursorFields, cursorOf, isAfter, isTime } from "./tool-cursor.ts";
import { heldPeriod } from "./usage-reader.ts";

/** The most characters of a project's cursor. */
export const maxProjectCursor = 24 * 1024;

/** Why the read of a repository failed. */
const failures = [
  "NOT_FOUND",
  "GITHUB_UNAVAILABLE",
  "LEFT_PROJECT",
  "REPO_NOT_LISTED",
  "LISTING_CAPPED",
] as const;

export type Failure = typeof failures[number];

/** What one repository added to the sums. */
interface RepoSum {
  id: number;
  name: string;
  /** Whether all of it was read. */
  done: boolean;
  issues: number;
  tokens: number;
  retry: number;
}

/** An Issue of a top list; its URL follows from the repository's name. */
interface TopIssue {
  repo: number;
  number: number;
  title: string;
  tokens: number;
  retry: number;
  retried: boolean;
}

export interface Tally {
  rows: Summed[];
  repos: Map<number, RepoSum>;
  /** The Issues of either top list, each once. */
  top: TopIssue[];
  skipped: Skips;
  failed: Map<number, { name: string; code: Failure }>;
}

export const emptyTally = (): Tally =>
  ({ rows: [], repos: new Map(), top: [], skipped: noSkips(), failed: new Map() });

/** Both top lists of the Issues kept; equals go by number, then by repository. */
function topsOf(top: readonly TopIssue[]) {
  return topLists(
    top.map((issue) => ({ ...issue, retry_share: shareOf(issue.retry, issue.tokens) })),
    (a, b) => a.number - b.number || a.repo - b.repo);
}

function addSkips(sum: Skipped, more: Skipped): void {
  sum.count += more.count;
  sum.urls.push(...more.urls.slice(0, maxSkippedUrls - sum.urls.length));
}

/** Adds what one read of the repository `id` counted. */
export function addRead(
  tally: Tally,
  { id, name }: { id: number; name: string },
  { issues, skipped, next }: {
    issues: readonly CountedIssue[];
    skipped: Skips;
    next?: Position;
  },
): void {
  const repo = tally.repos.get(id) ??
    { id, name, done: false, issues: 0, tokens: 0, retry: 0 };
  tally.repos.set(id, repo);
  repo.name = name;
  repo.done = next === undefined;
  for (const issue of issues) {
    issue.entries.forEach((entry) => merge(tally.rows, entry));
    const { number, title, tokens, retry_tokens: retry, retried } = ranked(issue);
    repo.issues += 1;
    repo.tokens += tokens;
    repo.retry += retry;
    tally.top.push({ repo: id, number, title, tokens, retry, retried });
  }
  const tops = topsOf(tally.top);
  const kept = [...tops.tokens, ...tops.retryShare];
  tally.top = tally.top.filter((issue) =>
    kept.some(({ repo, number }) => repo === issue.repo && number === issue.number));
  addSkips(tally.skipped.unreadable, skipped.unreadable);
  addSkips(tally.skipped.other_author, skipped.other_author);
}

/** The tables of the whole project, as one repository's summary has them. */
export function projectTables(tally: Tally) {
  const repos = [...tally.repos.values()].toSorted((a, b) => a.id - b.id);
  const tops = topsOf(tally.top);
  const listed = (list: typeof tops.tokens) => list.map((issue) => {
    const repo = tally.repos.get(issue.repo)!.name;
    return {
      repo,
      number: issue.number,
      title: issue.title,
      url: `https://github.com/${repo}/issues/${issue.number}`,
      tokens: issue.tokens,
      retry_tokens: issue.retry,
      retry_share: issue.retry_share,
    };
  });
  return {
    issues_counted: repos.reduce((sum, repo) => sum + repo.issues, 0),
    ...usageTables(tally.rows),
    top_tokens: listed(tops.tokens),
    top_retry_share: listed(tops.retryShare),
    repos: repos.map(({ name, issues, tokens, retry }) => ({
      repo: name,
      issues_counted: issues,
      tokens,
      retry_tokens: retry,
      retry_share: shareOf(retry, tokens),
    })),
  };
}

/** All tokens counted so far. */
export const tokensOf = ({ rows }: Tally) =>
  rows.reduce((sum, row) => sum + amount(row.total), 0);

/** Where a project's read goes on inside a repository. */
export interface Place {
  repo: number;
  from: Position;
}

/** What a cursor holds: the call it goes on, where, and what was read before. */
export interface Resumed {
  org: string;
  project: string;
  period: Period;
  place?: Place;
  tally: Tally;
}

const countsOf = (counts: TokenCounts) =>
  tokenColumns.map((column) => counts[column] ?? null);

/** The cursor of `resumed`, with a checksum against miscopying. */
export function projectCursor({ org, project, period, place, tally }: Resumed): string {
  const data = {
    org,
    project,
    since: new Date(period.since).toISOString(),
    until: new Date(period.until).toISOString(),
    at: place === undefined
      ? null
      : [place.repo, place.from.after, place.from.created, place.from.number],
    w: tally.rows.map((row) => [
      row.stage,
      row.role,
      row.runs,
      row.retries,
      countsOf(row.total),
      countsOf(row.retry),
      row.used.map(({ provider, model }) => [provider, model]),
      Number(row.partial),
    ]),
    r: [...tally.repos.values()].map((repo) =>
      [repo.id, repo.name, Number(repo.done), repo.issues, repo.tokens, repo.retry]),
    t: tally.top.map((issue) => [issue.repo, issue.number, issue.title, issue.tokens,
      issue.retry, Number(issue.retried)]),
    k: [tally.skipped.unreadable, tally.skipped.other_author]
      .map(({ count, urls }) => [count, urls]),
    f: [...tally.failed].map(([id, { name, code }]) => [id, name, code]),
  };
  return cursorOf({ ...data, sum: fnv1a(JSON.stringify(data)) });
}

/** Thrown inside the reading of a cursor whose fields are not what was written. */
class Malformed extends Error {}

function must(holds: boolean): void {
  if (!holds) {
    throw new Malformed();
  }
}

function list(value: unknown): unknown[] {
  must(Array.isArray(value));
  return value as unknown[];
}

function count(value: unknown): number {
  must(Number.isSafeInteger(value) && (value as number) >= 0);
  return value as number;
}

function text(value: unknown): string {
  must(typeof value === "string");
  return value as string;
}

function flag(value: unknown): boolean {
  must(value === 0 || value === 1);
  return value === 1;
}

function repoName(value: unknown): string {
  const name = text(value);
  must(/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/.test(name));
  return name;
}

function counts(value: unknown): TokenCounts {
  const held = list(value);
  const found: TokenCounts = {};
  tokenColumns.forEach((column, i) => {
    if (held[i] !== null) {
      found[column] = count(held[i]);
    }
  });
  return found;
}

function rowOf(value: unknown): Summed {
  const [stage, role, runs, retries, total, retry, used, partial] = list(value);
  const name = text(stage);
  must(isStage(name));
  return {
    stage: name as Summed["stage"],
    role: text(role),
    runs: count(runs),
    retries: count(retries),
    total: counts(total),
    retry: counts(retry),
    used: list(used).map((use) => {
      const [provider, model] = list(use);
      return { provider: text(provider), model: text(model) };
    }),
    partial: flag(partial),
  };
}

function placeOf(value: unknown): Place | undefined {
  if (value === null) {
    return undefined;
  }
  const [repo, after, created, number] = list(value);
  must(isAfter(after) && (created === null || isTime(created)));
  return {
    repo: count(repo),
    from: {
      after: after as string | null,
      created: created as string | null,
      number: count(number),
    },
  };
}

function tallyOf({ w, r, t, k, f }: Record<string, unknown>): Tally {
  const tally = emptyTally();
  tally.rows = list(w).map(rowOf);
  for (const value of list(r)) {
    const [id, name, done, issues, tokens, retry] = list(value);
    tally.repos.set(count(id), {
      id: count(id),
      name: repoName(name),
      done: flag(done),
      issues: count(issues),
      tokens: count(tokens),
      retry: count(retry),
    });
  }
  tally.top = list(t).map((value) => {
    const [repo, number, title, tokens, retry, retried] = list(value);
    must(tally.repos.has(count(repo)));
    return {
      repo: count(repo),
      number: count(number),
      title: text(title),
      tokens: count(tokens),
      retry: count(retry),
      retried: flag(retried),
    };
  });
  const [unreadable, other] = list(k).map((value) => {
    const [total, urls] = list(value);
    return { count: count(total), urls: list(urls).map(text) };
  });
  must(unreadable !== undefined && other !== undefined);
  tally.skipped = { unreadable, other_author: other };
  for (const value of list(f)) {
    const [id, name, code] = list(value);
    const known = failures.find((failure) => failure === code);
    must(known !== undefined);
    tally.failed.set(count(id), { name: repoName(name), code: known! });
  }
  return tally;
}

/**
 * What the cursor `value` holds; `undefined` unless it came as it was made. The checksum
 * is no signature, so every field is checked.
 */
export function resumedProject(value: string): Resumed | undefined {
  const { v, sum, ...data } = cursorFields(value, maxProjectCursor) ?? {};
  if (v === undefined || sum !== fnv1a(JSON.stringify(data))) {
    return undefined;
  }
  const period = heldPeriod(data.since, data.until);
  if (period === undefined) {
    return undefined;
  }
  try {
    return {
      org: text(data.org),
      project: text(data.project),
      period,
      place: placeOf(data.at),
      tally: tallyOf(data),
    };
  } catch (error) {
    if (error instanceof Malformed) {
      return undefined;
    }
    throw error;
  }
}
