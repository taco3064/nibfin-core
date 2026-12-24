// The cursor of a project's usage summary: what it carries comes back as it went, and one
// whose fields are not what was written is refused even with a matching checksum.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fnv1a } from "./fnv.ts";
import { cursorFields, cursorOf } from "./tool-cursor.ts";
import {
  addRead,
  emptyTally,
  projectCursor,
  type Resumed,
  resumedProject,
} from "./usage-tally.ts";

function resumed(): Resumed {
  const tally = emptyTally();
  addRead(tally, { id: 1, name: "ann/app" }, {
    issues: [{
      number: 3,
      title: "中文標題 é",
      url: "https://github.com/ann/app/issues/3",
      entries: [{
        job: "j", stage: "deliver", role: "writer", runs: 1, total: { output: 4 },
        retries: 1, retry: { cacheRead: 2 }, partial: true, keys: ["s:1"],
        used: [{ provider: "claude", model: "m1" }],
      }],
    }],
    skipped: {
      unreadable: { count: 1, urls: ["u"] },
      other_author: { count: 0, urls: [] },
    },
    next: { after: "c50", created: "2026-12-01T00:00:00Z", number: 3 },
  });
  tally.failed.set(2, { name: "ann/web", code: "NOT_FOUND" });
  return {
    org: "ann",
    project: "p1",
    period: {
      since: Date.parse("2026-12-07T00:00:00Z"),
      until: Date.parse("2026-12-08T00:00:00Z"),
    },
    place: {
      repo: 1,
      from: { after: "c50", created: "2026-12-01T00:00:00Z", number: 3 },
    },
    tally,
  };
}

/** A cursor of `data` with the checksum that fits it. */
const sealed = (data: object) =>
  cursorOf({ ...data, sum: fnv1a(JSON.stringify(data)) });

describe("the cursor of a project's usage", () => {
  it("comes back as it went", () => {
    for (const given of [resumed(), { ...resumed(), place: undefined }]) {
      assert.deepEqual(resumedProject(projectCursor(given)), given);
    }
  });

  it("is refused when a field is not what was written", () => {
    const { v, sum, ...good } = cursorFields(projectCursor(resumed()), 24_576)!;
    assert.ok(v !== undefined && sum !== undefined);
    assert.ok(resumedProject(sealed(good)));
    const row = (good.w as unknown[][])[0];
    const repo = (good.r as unknown[][])[0];
    const top = (good.t as unknown[][])[0];
    const put = (list: unknown[], at: number, value: unknown) =>
      list.map((found, i) => i === at ? value : found);
    for (const over of [
      { org: 1 },
      { project: null },
      { since: "soon" },
      { until: "2026-12-20T00:00:00Z" },
      { at: 1 },
      { at: [1, "\"", null, 0] },
      { at: [1, null, "soon", 0] },
      { at: [1, null, null, -1] },
      { w: {} },
      { w: [put(row, 0, "merge")] },
      { w: [put(row, 1, 1)] },
      { w: [put(row, 2, 1.5)] },
      { w: [put(row, 4, [null, null, null, "4"])] },
      { w: [put(row, 6, [["claude", 1]])] },
      { w: [put(row, 7, true)] },
      { r: [put(repo, 1, "app")] },
      { r: [put(repo, 2, 2)] },
      { t: [put(top, 0, 9)] },
      { t: [put(top, 2, null)] },
      { k: [[0, []]] },
      { k: [[0, [1]], [0, []]] },
      { f: [[2, "ann/web", "BROKEN"]] },
      { f: [[2, "web", "NOT_FOUND"]] },
    ]) {
      assert.equal(resumedProject(sealed({ ...good, ...over })), undefined,
        JSON.stringify(over));
    }
    assert.equal(resumedProject(cursorOf({ ...good, sum: "0" })), undefined);
    assert.equal(resumedProject("!"), undefined);
  });

  it("is UTF-8, and other bytes are no cursor", () => {
    const ascii = Buffer.from(JSON.stringify({ v: 1, a: "b" })).toString("base64url");
    assert.equal(cursorOf({ a: "b" }), ascii);
    assert.equal(cursorFields(cursorOf({ a: "中" }))!.a, "中");
    const latin = Buffer.from("{\"v\":1,\"a\":\"é\"}", "latin1").toString("base64url");
    assert.equal(cursorFields(latin), undefined);
  });
});
