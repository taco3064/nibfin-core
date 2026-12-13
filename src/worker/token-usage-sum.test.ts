import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Entry } from "../stages/usage-record.ts";
import { usageSummary, usageTables } from "./token-usage-sum.ts";

const entry = (over: Partial<Entry> = {}): Entry => ({
  job: "j1",
  stage: "deliver",
  role: "writer",
  runs: 1,
  total: { uncachedInput: 10, output: 90 },
  retries: 0,
  retry: {},
  used: [{ provider: "claude", model: "m1" }],
  partial: false,
  keys: [],
  ...over,
});

const issue = (number: number, ...entries: Entry[]) =>
  ({ number, title: `T${number}`, url: `u${number}`, entries });

const counts = (
  uncached: number | null,
  read: number | null,
  write: number | null,
  output: number | null,
) => ({ uncached_input: uncached, cache_read: read, cache_write: write, output });

describe("usageTables", () => {
  it("adds up per stage and role, with null for a column no run reported", () => {
    const tables = usageTables([
      entry({ stage: "review", role: "reviewer" }),
      entry(),
      entry({
        job: "j2",
        runs: 2,
        retries: 1,
        retry: { output: 40 },
        total: { cacheRead: 100, output: 100 },
        used: [{ provider: "codex", model: "m2" }, { provider: "claude", model: "m1" }],
        partial: true,
      }),
      entry({ role: "accept", total: { output: 1 } }),
      entry({ stage: "route", role: "route", total: {}, used: [] }),
      entry({ stage: "shape", role: "shaper" }),
    ]);
    assert.deepEqual(tables.rows.map(({ stage, role }) => `${stage} ${role}`), [
      "shape shaper",
      "deliver accept",
      "deliver writer",
      "review reviewer",
      "route route",
    ]);
    assert.deepEqual(tables.rows[2], {
      stage: "deliver",
      role: "writer",
      runs: 3,
      retries: 1,
      tokens: counts(10, 100, null, 190),
      retry_tokens: counts(null, null, null, 40),
      retry_share: 0.133,
      models: [{ provider: "claude", model: "m1" }, { provider: "codex", model: "m2" }],
      partial: true,
    });
    assert.equal(tables.rows[4].retry_share, null);
    assert.deepEqual(tables.stages.map(({ stage, runs }) => [stage, runs]),
      [["shape", 1], ["deliver", 4], ["review", 1], ["route", 1]]);
    assert.equal(tables.total.runs, 7);
    assert.equal(tables.total.partial, true);
    assert.equal(tables.models.length, 2);
  });
});

describe("usageSummary", () => {
  it("names the 5 Issues that used and retried the most, ties by number", () => {
    const plain = (number: number, output: number) =>
      issue(number, entry({ total: { output } }));
    const retried = (number: number, retry: number) => issue(number, entry({
      total: { output: 100 }, retries: 1, retry: { output: retry },
    }));
    const found = usageSummary([
      plain(9, 500), plain(3, 500), plain(1, 1), retried(8, 10), retried(7, 50),
      retried(6, 50), retried(5, 20), retried(4, 30), retried(2, 40),
      issue(10, entry({ total: {}, retries: 1 })),
    ]);
    assert.equal(found.issues_counted, 10);
    assert.deepEqual(found.top_tokens.map(({ number }) => number), [3, 9, 2, 4, 5]);
    assert.deepEqual(found.top_retry_share.map(({ number }) => number),
      [6, 7, 2, 4, 5]);
    assert.deepEqual(found.top_retry_share[0], {
      number: 6, title: "T6", url: "u6", tokens: 100, retry_tokens: 50,
      retry_share: 0.5,
    });
    const empty = usageSummary([issue(1, entry({ total: {}, retries: 1 }))]);
    assert.equal(empty.top_retry_share[0].retry_share, null);
  });

  it("adds up nothing", () => {
    const none = usageSummary([]);
    assert.deepEqual(none.rows, []);
    assert.deepEqual(none.total.tokens, counts(null, null, null, null));
    assert.deepEqual(none.top_tokens, []);
  });
});
