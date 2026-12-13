// The values the period metrics carry from part to part, and the cursor they travel in.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fnv1a } from "./fnv.ts";
import type { QualityIssue } from "./quality-read.ts";
import {
  add,
  blockOf,
  dayIndexes,
  emptyTally,
  hasCutEvents,
  maxQualityCursor,
  note,
  qualityCursor,
  qualityFields,
  spansOf,
  tallyOf,
} from "./quality-tally.ts";
import { listingCapped } from "./tool-scope.ts";
import { zonedPeriod } from "./zoned-days.ts";

const at = (day: number, hour = 0, minute = 0, second = 0) =>
  Date.UTC(2026, 11, day, hour, minute, second);

const spans = spansOf(zonedPeriod(
  { from: "2026-12-10", to: "2026-12-11" }, at(13), 7));
const days = spans.dates.length + spans.previousDates.length;

const issue = (over: Partial<QualityIssue>): QualityIssue => ({
  repo: "ann/app",
  number: 1,
  title: "t",
  url: "u",
  createdAt: at(10),
  closedAt: at(10, 1, 0, 29),
  delivered: true,
  pendingMs: null,
  reopenedAt: [],
  reopensComplete: true,
  ...over,
});

function filled() {
  const tally = emptyTally();
  add(tally, spans, issue({ pendingMs: 90_000, reopenedAt: [at(8), at(12, 1)] }));
  add(tally, spans, issue({ repo: "ann/web", closedAt: at(9), createdAt: at(8) }));
  note(tally, listingCapped);
  // A problem a later part may clear is not carried.
  note(tally, { code: "PAGE_CAP", message: "m" });
  return tally;
}

const decoded = (cursor: string) =>
  JSON.parse(Buffer.from(cursor, "base64url").toString()) as Record<string, unknown>;

const encoded = (data: object) =>
  Buffer.from(JSON.stringify(data)).toString("base64url");

describe("the values of a read", () => {
  it("keeps whole minutes by repository and day", () => {
    const tally = filled();
    const period = blockOf(tally, dayIndexes(spans));
    // 60 minutes and 29 seconds, and a spell of a minute and a half.
    assert.deepEqual(
      [period.delivered, period.lead_time_median_hours, period.pending_median_hours],
      [1, 1, 0]);
    assert.deepEqual(tally.repos.get("ann/app")!.days.get(0)!.leads, [60]);
    assert.deepEqual(tally.repos.get("ann/app")!.days.get(0)!.pendings, [2]);
    const previous = blockOf(tally, dayIndexes(spans, true), [], "ann/web");
    assert.deepEqual([previous.delivered, previous.lead_time_median_hours], [1, 24]);
    assert.deepEqual([tally.read, [...tally.codes.keys()], hasCutEvents(tally)],
      [2, ["LISTING_CAPPED"], false]);
  });

  it("travels in the cursor and comes back the same", () => {
    const tally = filled();
    add(tally, spans, issue({ pendingMs: undefined }));
    add(tally, spans, issue({ repo: "ann/web", reopensComplete: false }));
    const cursor = qualityCursor({ org: "ann" }, tally);
    const fields = qualityFields(cursor)!;
    assert.equal(fields.org, "ann");
    assert.deepEqual(tallyOf(fields, days), tally);
    assert.equal(hasCutEvents(tally), true);
  });

  it("refuses a cursor that was not copied as it was", () => {
    const cursor = qualityCursor({ org: "ann" }, filled());
    const middle = Math.floor(cursor.length / 2);
    const data = decoded(cursor);
    for (const changed of [
      cursor.slice(0, middle) + (cursor[middle] === "A" ? "B" : "A") +
        cursor.slice(middle + 1),
      cursor.slice(0, middle) + cursor.slice(middle + 1),
      encoded({ ...data, n: 3 }),
      encoded({ ...data, sum: undefined }),
      encoded({ ...data, v: 2 }),
      "!",
    ]) {
      assert.equal(qualityFields(changed), undefined, changed);
    }
  });

  it("refuses values that are not ones it carries", () => {
    const good = { n: 1, c: ["NOT_FOUND"], r: [["ann/app", 0, [[0, [1], [], 0, 0]]]] };
    assert.notEqual(tallyOf(good, days), undefined);
    const day = (value: unknown[]) => ({ r: [["ann/app", 0, [value]]] });
    for (const over of [
      { n: -1 }, { n: "1" }, { c: {} }, { c: ["PAGE_CAP"] }, { r: {} }, { r: [1] },
      { r: [[1, 0, []]] }, { r: [["no slash", 0, []]] }, { r: [["ann/app", 2, []]] },
      { r: [["ann/app", 0, {}]] }, { r: [["ann/app", 0, [1]]] },
      day([days, [], [], 0, 0]), day([-1, [], [], 0, 0]), day([0, [-1], [], 0, 0]),
      day([0, [1.5], [], 0, 0]), day([0, {}, [], 0, 0]), day([0, [], ["1"], 0, 0]),
      day([0, [], [2 ** 53], 0, 0]), day([0, [], [], -1, 0]), day([0, [], [], 0, true]),
    ]) {
      assert.equal(tallyOf({ ...good, ...over }, days), undefined, JSON.stringify(over));
    }
  });

  it("takes a cursor of up to 16 KiB", () => {
    const made = (length: number) => {
      const data = { note: "x".repeat(length), n: 0, c: [], r: [] };
      return encoded({ v: 1, ...data, sum: fnv1a(JSON.stringify(data)) });
    };
    let length = 12_000;
    while (made(length + 1).length <= maxQualityCursor) {
      length += 1;
    }
    assert.notEqual(qualityFields(made(length)), undefined);
    assert.equal(qualityFields(made(length + 1)), undefined);
  });
});
