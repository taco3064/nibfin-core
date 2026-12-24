// Adds up the usage records of Issues for the MCP usage tools (Proposal R14.25): per
// stage and role, per stage and in total, with the providers and models used and the
// Issues that used or retried the most. It reads nothing and holds token counts only.
import { addCounts, type TokenCounts, tokenColumns } from "../agent/token-counts.ts";
import { type Entry, stageOrder } from "../stages/usage-record.ts";
import type { CountedIssue } from "./token-usage-read.ts";

/** What the sums read of an entry; a row merged from several entries has the same. */
export type Summed = Pick<
  Entry,
  "stage" | "role" | "runs" | "total" | "retries" | "retry" | "used" | "partial"
>;

/** How many Issues each top list names. */
const topSize = 5;

/** The four counts as the tools answer them; `null` for one no run reported. */
const shown = (counts: TokenCounts) => ({
  uncached_input: counts.uncachedInput ?? null,
  cache_read: counts.cacheRead ?? null,
  cache_write: counts.cacheWrite ?? null,
  output: counts.output ?? null,
});

const added = (entries: readonly Summed[], pick: (entry: Summed) => TokenCounts) =>
  entries.map(pick).reduce<TokenCounts>(addCounts, {});

export const amount = (counts: TokenCounts) =>
  tokenColumns.reduce((sum, column) => sum + (counts[column] ?? 0), 0);

/** The retries' share of all tokens, to 3 decimals; `null` without any token. */
export function shareOf(retry: number, total: number): number | null {
  return total === 0 ? null : Math.round((retry / total) * 1000) / 1000;
}

/** Every provider and model of `entries`, each once. */
function modelsOf(entries: readonly Summed[]) {
  const models = new Map<string, { provider: string; model: string }>();
  for (const { used } of entries) {
    for (const { provider, model } of used) {
      models.set(`${provider} ${model}`, { provider, model });
    }
  }
  return [...models.values()];
}

/** What `entries` add up to. */
function sum(entries: readonly Summed[]) {
  const total = added(entries, (entry) => entry.total);
  const retry = added(entries, (entry) => entry.retry);
  return {
    runs: entries.reduce((runs, entry) => runs + entry.runs, 0),
    retries: entries.reduce((retries, entry) => retries + entry.retries, 0),
    tokens: shown(total),
    retry_tokens: shown(retry),
    retry_share: shareOf(amount(retry), amount(total)),
    models: modelsOf(entries),
    partial: entries.some((entry) => entry.partial),
  };
}

const rank = (stage: Summed["stage"]) => {
  const index = stageOrder.indexOf(stage);
  return index === -1 ? stageOrder.length : index;
};

/** `entries` in groups of one `key`, by stage order and then by key. */
function grouped(entries: readonly Summed[], key: (entry: Summed) => string) {
  const groups = Map.groupBy(entries, key);
  return [...groups].toSorted(([a, [x]], [b, [y]]) =>
    rank(x.stage) - rank(y.stage) || a.localeCompare(b))
    .map(([, group]) => group);
}

/** The rows per stage and role, the stages, the total and the models of `entries`. */
export function usageTables(entries: readonly Summed[]) {
  return {
    rows: grouped(entries, (entry) => `${entry.stage} ${entry.role}`)
      .map((group) => ({ stage: group[0].stage, role: group[0].role, ...sum(group) })),
    stages: grouped(entries, (entry) => entry.stage)
      .map((group) => ({ stage: group[0].stage, ...sum(group) })),
    total: sum(entries),
    models: modelsOf(entries),
  };
}

/** `rows` with `entry` added to the row of its stage and role. */
export function merge(rows: Summed[], entry: Summed): void {
  const at = rows.findIndex(
    ({ stage, role }) => stage === entry.stage && role === entry.role);
  const both = at < 0 ? [entry] : [rows[at], entry];
  const row: Summed = {
    stage: entry.stage,
    role: entry.role,
    runs: both.reduce((runs, each) => runs + each.runs, 0),
    total: added(both, (each) => each.total),
    retries: both.reduce((retries, each) => retries + each.retries, 0),
    retry: added(both, (each) => each.retry),
    used: modelsOf(both),
    partial: both.some((each) => each.partial),
  };
  rows[at < 0 ? rows.length : at] = row;
}

/** What one Issue used in all, as the top lists compare it. */
export function ranked({ number, title, url, entries }: CountedIssue) {
  const tokens = amount(added(entries, (entry) => entry.total));
  const retry = amount(added(entries, (entry) => entry.retry));
  return {
    number,
    title,
    url,
    tokens,
    retry_tokens: retry,
    retry_share: shareOf(retry, tokens),
    retried: entries.some((entry) => entry.retries > 0),
  };
}

/**
 * The Issues of `each` that used the most tokens, and those of the retried ones with the
 * highest retry share; `tie` orders equals.
 */
export function topLists<
  T extends { tokens: number; retry_share: number | null; retried: boolean },
>(each: readonly T[], tie: (a: T, b: T) => number) {
  const top = (list: readonly T[], by: (issue: T) => number) =>
    list.toSorted((a, b) => by(b) - by(a) || tie(a, b)).slice(0, topSize);
  return {
    tokens: top(each, (issue) => issue.tokens),
    retryShare: top(
      each.filter((issue) => issue.retried), (issue) => issue.retry_share ?? 0),
  };
}

/** The Issues of a summary added up, with those that used and retried the most. */
export function usageSummary(issues: readonly CountedIssue[]) {
  const top = topLists(issues.map(ranked), (a, b) => a.number - b.number);
  const listed = (list: typeof top.tokens) =>
    list.map(({ number, title, url, tokens, retry_tokens: retry, retry_share: share }) =>
      ({ number, title, url, tokens, retry_tokens: retry, retry_share: share }));
  return {
    issues_counted: issues.length,
    ...usageTables(issues.flatMap((issue) => issue.entries)),
    top_tokens: listed(top.tokens),
    top_retry_share: listed(top.retryShare),
  };
}
