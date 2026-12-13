// Adds up the usage records of Issues for the MCP usage tools (Proposal R14.25): per
// stage and role, per stage and in total, with the providers and models used and the
// Issues that used or retried the most. It reads nothing and holds token counts only.
import { addCounts, type TokenCounts, tokenColumns } from "../agent/token-counts.ts";
import { type Entry, stageOrder } from "../stages/usage-record.ts";
import type { CountedIssue } from "./token-usage-read.ts";

/** How many Issues each top list names. */
const topSize = 5;

/** The four counts as the tools answer them; `null` for one no run reported. */
const shown = (counts: TokenCounts) => ({
  uncached_input: counts.uncachedInput ?? null,
  cache_read: counts.cacheRead ?? null,
  cache_write: counts.cacheWrite ?? null,
  output: counts.output ?? null,
});

const added = (entries: readonly Entry[], pick: (entry: Entry) => TokenCounts) =>
  entries.map(pick).reduce<TokenCounts>(addCounts, {});

const amount = (counts: TokenCounts) =>
  tokenColumns.reduce((sum, column) => sum + (counts[column] ?? 0), 0);

/** The retries' share of all tokens, to 3 decimals; `null` without any token. */
function shareOf(retry: number, total: number): number | null {
  return total === 0 ? null : Math.round((retry / total) * 1000) / 1000;
}

/** Every provider and model of `entries`, each once. */
function modelsOf(entries: readonly Entry[]) {
  const models = new Map<string, { provider: string; model: string }>();
  for (const { used } of entries) {
    for (const { provider, model } of used) {
      models.set(`${provider} ${model}`, { provider, model });
    }
  }
  return [...models.values()];
}

/** What `entries` add up to. */
function sum(entries: readonly Entry[]) {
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

const rank = (stage: Entry["stage"]) => {
  const index = stageOrder.indexOf(stage);
  return index === -1 ? stageOrder.length : index;
};

/** `entries` in groups of one `key`, by stage order and then by key. */
function grouped(entries: readonly Entry[], key: (entry: Entry) => string) {
  const groups = Map.groupBy(entries, key);
  return [...groups].toSorted(([a, [x]], [b, [y]]) =>
    rank(x.stage) - rank(y.stage) || a.localeCompare(b))
    .map(([, group]) => group);
}

/** The rows per stage and role, the stages, the total and the models of `entries`. */
export function usageTables(entries: readonly Entry[]) {
  return {
    rows: grouped(entries, (entry) => `${entry.stage} ${entry.role}`)
      .map((group) => ({ stage: group[0].stage, role: group[0].role, ...sum(group) })),
    stages: grouped(entries, (entry) => entry.stage)
      .map((group) => ({ stage: group[0].stage, ...sum(group) })),
    total: sum(entries),
    models: modelsOf(entries),
  };
}

function ranked({ number, title, url, entries }: CountedIssue) {
  const tokens = amount(added(entries, (entry) => entry.total));
  const retry = amount(added(entries, (entry) => entry.retry));
  return {
    number,
    title,
    url,
    tokens,
    retry_tokens: retry,
    retry_share: shareOf(retry, tokens),
  };
}

/** The Issues of a summary added up, with those that used and retried the most. */
export function usageSummary(issues: readonly CountedIssue[]) {
  const each = issues.map((issue) => ({
    ...ranked(issue),
    retried: issue.entries.some((entry) => entry.retries > 0),
  }));
  const top = (list: typeof each, by: (issue: (typeof each)[number]) => number) =>
    list.toSorted((a, b) => by(b) - by(a) || a.number - b.number)
      .slice(0, topSize)
      .map(({ number, title, url, tokens, retry_tokens: retry, retry_share: share }) =>
        ({ number, title, url, tokens, retry_tokens: retry, retry_share: share }));
  return {
    issues_counted: issues.length,
    ...usageTables(issues.flatMap((issue) => issue.entries)),
    top_tokens: top(each, (issue) => issue.tokens),
    top_retry_share: top(
      each.filter((issue) => issue.retried), (issue) => issue.retry_share ?? 0),
  };
}
