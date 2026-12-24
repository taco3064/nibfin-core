// The `next_steps` tool's parts, cursor and the room of one request.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import "./fake-cloudflare.test.ts";
import {
  host,
  type Obj,
  usageBody,
  type World,
  everything,
  started,
  tool,
  next,
  refusal,
  parts,
  kinds,
  checks,
  direct,
  fieldsOf,
  nowNamed,
} from "./fake-next.test.ts";

const { cursorOf } = await import("./tool-cursor.ts");
const { continuationOf, cursorFor } = await import("./mcp-next-cursor.ts");
const { maxKeys } = await import("./mcp-next-usage.ts");
const { stageOrder } = await import("../stages/usage-record.ts");

let logMock: ReturnType<typeof mock.method>;
beforeEach(() => {
  logMock = mock.method(console, "log", () => {});
});
afterEach(() => logMock.mock.restore());

describe("next_steps: parts and the cursor", () => {
  /** One installation per repository, so that no call reads them all. */
  const chain = (count: number, tweak: (login: string, obj: Obj) => Obj = (_, o) => o):
    World => {
    const installs = Array.from({ length: count }, (_, i): [number, string] =>
      i === 0 ? [42, "ann"] : [42 + i, `o${42 + i}`]);
    return {
      installs,
      objects: Object.fromEntries(installs.map(([id, login]) => [id, tweak(login, {
        mine: { repos: [`${login}/app`], hosts: ["box"] },
        hosts: [host()],
        projects: [{ repos: [{ name: `${login}/app` }], latest: 1 }],
      })])),
      covered: Object.fromEntries(installs.map(([id, login]) => [id, [`${login}/app`]])),
    };
  };

  it("checks fewer repositories on each call and ends in nothing to do", async () => {
    const session = await started(chain(6));
    const all = await parts(session);
    assert.ok(all.length > 1, "several parts");
    assert.deepEqual(all.slice(0, -1).map((part) => part.nothing_to_do),
      all.slice(0, -1).map(() => false));
    assert.equal(all.at(-1)!.nothing_to_do, true);
    assert.ok(all.slice(0, -1).every((part) => /cursor: next_cursor/.test(part.next!)));
    const sizes = all.slice(0, -1).map((part) =>
      (fieldsOf(part.next_cursor!) as
        { remaining: string[] }).remaining.length);
    assert.deepEqual(sizes, sizes.toSorted((a, b) => b - a));
  });

  it("keeps a first part's findings from being forgotten by the last part", async () => {
    const session = await started(chain(6, (login, obj) =>
      login === "ann" ? { ...obj, projects: [] } : obj));
    const all = await parts(session);
    assert.ok(all.length > 1);
    assert.deepEqual(kinds(all[0]), ["proposal"]);
    assert.deepEqual(kinds(all.at(-1)!), []);
    assert.equal(all.at(-1)!.nothing_to_do, false);
  });

  it("keeps an unreadable or unresolved part from ending in nothing to do", async () => {
    const unreadable = await parts(await started({ ...chain(6), covered: {
      ...chain(6).covered, 42: [],
    } }));
    assert.ok(unreadable.length > 1);
    assert.equal(unreadable.at(-1)!.nothing_to_do, false);
    const unchecked = await parts(await started(chain(6, (login, obj) =>
      login === "ann" ? { ...obj, projects: "failed" } : obj)));
    assert.ok(unchecked.length > 1);
    assert.equal(unchecked.at(-1)!.nothing_to_do, false);
    assert.ok(unchecked.some((part) => part.unchecked.length > 0));
  });

  it("stops with a cursor when a read does not fit, dropping no target", async () => {
    const session = await started(chain(6));
    const first = await next(session);
    assert.ok(first.next_cursor !== undefined);
    const fields = fieldsOf(first.next_cursor);
    assert.ok(fields.remaining.length > 0 && fields.remaining.length < 6);
    assert.equal(fields.clean, true);
    const names = chain(6).installs!.map(([, login]) => `${login}/app`).toSorted();
    // What was not checked is exactly what is left, in order.
    assert.deepEqual(
      fields.remaining, names.slice(names.length - fields.remaining.length));
  });

  const since = "2026-12-06T12:00:00.000Z";
  const until = "2026-12-13T12:00:00.000Z";
  const noTally = { stages: {}, retryTokens: 0, lists: {}, gap: false };
  /** The `signals` of a cursor, with some fields changed. */
  const state = (over: object = {}) => ({
    repo: "ann/app", since, until, after: null, created: null, number: 0,
    tally: noTally, ...over,
  });
  const tallied = (over: object) => state({ tally: { ...noTally, ...over } });
  const cursorWith = (signals: unknown, over: object = {}) =>
    cursorOf({ remaining: [], clean: true, manual: [], signals, ...over });
  const deliver = { tokens: 1, runs: 1, retries: 1 };
  const listed = (issues: unknown, retries: unknown = 1) => ({ issues, retries });
  const many = Object.fromEntries(
    Array.from({ length: 31 }, (_, i) => [`deliver/r${i}`, listed([1])]));

  it("refuses a bad cursor, and a cursor with repos", async () => {
    const session = await started();
    const bad = [
      "not a cursor",
      "x".repeat(25_000),
      cursorOf({ remaining: [], clean: "yes", manual: [] }),
      cursorOf({ remaining: "ann/app", clean: true, manual: [] }),
      cursorOf({ remaining: ["not a repo"], clean: true, manual: [] }),
      cursorOf({
        remaining: Array.from({ length: 101 }, () => "ann/app"),
        clean: true,
        manual: [],
      }),
      // The shape of a cursor from before manual Issues were checked.
      cursorOf({ remaining: [], clean: true }),
      cursorOf({ remaining: [], clean: true, manual: ["not a repo"] }),
      cursorOf({
        remaining: Array.from({ length: 50 }, () => "ann/app"),
        clean: true,
        manual: Array.from({ length: 51 }, () => "ann/app"),
      }),
      ...[
        "x",
        state({ repo: 3 }),
        state({ repo: "ann" }),
        state({ since: "no" }),
        state({ after: "bad cursor!" }),
        state({ created: "no" }),
        state({ number: -1 }),
        state({ since: until, until: since }),
        state({ since: "2026-11-01T00:00:00Z" }),
        state({ tally: 1 }),
        tallied({ lists: 1 }),
        tallied({ retryTokens: -1 }),
        tallied({ gap: 1 }),
        tallied({ stages: { nope: deliver } }),
        tallied({ stages: { deliver: { ...deliver, tokens: -1 } } }),
        tallied({ stages: { deliver: 3 } }),
        tallied({ lists: { "nope/writer": listed([1]) } }),
        tallied({ lists: { "deliver/": listed([1]) } }),
        tallied({ lists: { "deliver/a/b": listed([1]) } }),
        tallied({ lists: { "deliver/a": listed([1, 2, 3, 4]) } }),
        tallied({ lists: { "deliver/a": listed([-1]) } }),
        tallied({ lists: { "deliver/a": listed("1") } }),
        tallied({ lists: { "deliver/a": listed([1], -1) } }),
        tallied({ lists: { "deliver/a": { issues: [1] } } }),
        // The shape of a cursor from before retries were counted per role.
        tallied({ lists: { "deliver/a": [1] } }),
        tallied({ lists: many }),
      ].map((signals) => cursorWith(signals)),
    ];
    for (const cursor of bad) {
      const { result, error } = await tool(session, { cursor });
      const text = result?.content[0].text ?? error?.message ?? "";
      assert.match(text, /CURSOR_INVALID|Invalid argument/, cursor.slice(0, 40));
    }
    const good = cursorOf({ remaining: [], clean: true, manual: [] });
    const mixed = await refusal(session, { repos: ["ann/app"], cursor: good });
    assert.match(mixed, /INVALID_ARGUMENT/);
    assert.match(await refusal(session, { repos: [3] }), /INVALID_ARGUMENT/);
    assert.match(await refusal(session, { repos: ["a/b/c/d"] }), /INVALID_ARGUMENT/);
    const wrong = await tool(session, {
      repos: Array.from({ length: 101 }, () => "ann/app"),
    });
    assert.match(wrong.error!.message, /Invalid argument/);
  });

  it("accepts the largest cursor it writes for 100 repositories", () => {
    const name = (i: number) =>
      `${"o".repeat(39)}/${String(i).padStart(100, "n")}`;
    const big = 9_999_999;
    const stage = { tokens: 999_999_999_999, runs: big, retries: big };
    const continuation = {
      remaining: Array.from({ length: 50 }, (_, i) => name(i)),
      manual: Array.from({ length: 50 }, (_, i) => name(50 + i)),
      clean: false,
      signals: {
        repo: name(100),
        since,
        until,
        from: { after: "a".repeat(256), created: until, number: big },
        tally: {
          stages: Object.fromEntries(stageOrder.map((key) => [key, stage])),
          retryTokens: 999_999_999_999,
          lists: Object.fromEntries(Array.from({ length: maxKeys }, (_, i) => [
            `deliver/${String(i).padStart(64, "r")}`,
            listed([big, big - 1, big - 2], big) as { issues: number[]; retries: number },
          ])),
          gap: true,
        },
      },
    };
    assert.deepEqual(continuationOf(cursorFor(continuation)), continuation);
  });

  it("finishes a signal read from a good cursor, in parts and with an error",
    async () => {
      const entries = [
        { stage: "deliver", role: "writer", output: 500, retry: 1 },
        { stage: "review", role: "reviewer", output: 500 },
      ];
      const session = await started({
        usage: [1, 2, 3].map((number) => ({ number, body: usageBody(entries) })),
      });
      const more = ["ann/b"];
      const cursor = (over: object = {}) => cursorWith(state(), over);
      const last = await next(session, { cursor: cursor() });
      assert.deepEqual(kinds(last), ["repeat"]);
      assert.equal(last.next_cursor, undefined);
      // With targets left, the answer goes on with them and carries the verdict.
      const second = await next(session, { cursor: cursor({ remaining: more }) });
      assert.ok(second.next_cursor !== undefined);
      const carried = fieldsOf(second.next_cursor);
      assert.equal(carried.clean, false);
      assert.deepEqual(carried.remaining, more);
      assert.equal(carried.signals, undefined);
      // A clean carry stays clean when this read finds nothing.
      const quiet = await started({ usage: [] });
      const third = await next(quiet, { cursor: cursor({ remaining: more }) });
      assert.equal(fieldsOf(third.next_cursor!).clean, true);
      assert.equal((await next(quiet, { cursor: cursor() })).nothing_to_do, true);
      const dirty = await next(quiet, { cursor: cursor({ clean: false }) });
      assert.equal(dirty.nothing_to_do, false);
      // A read that fails names the failure; one with no room keeps its place.
      const failing = await started({ listing: { status: 500 } });
      const failed = await next(failing, { cursor: cursor({ remaining: more }) });
      assert.deepEqual(checks(failed), ["signals"]);
      assert.equal(fieldsOf(failed.next_cursor!).clean, false);
      const slow = await started({ outOfRoom: (path) => path === "/app" });
      const again = await next(slow, { cursor: cursor({ remaining: more }) });
      assert.ok(again.next_cursor !== undefined);
      assert.deepEqual(fieldsOf(again.next_cursor).signals?.repo, "ann/app");
    });

  it("goes on with a signal read in the cursor across parts", async () => {
    const entries = [{ stage: "deliver", role: "writer", output: 500 }];
    const padded = Array.from({ length: 12 }, (_, i) => ({
      number: i + 1,
      body: usageBody(entries, 30_000),
    }));
    const session = await started({ usage: padded });
    const first = await next(session);
    assert.ok(first.next_cursor !== undefined);
    const fields = fieldsOf(first.next_cursor);
    assert.ok(fields.signals!.number > 0 || fields.signals!.created !== null);
    const second = await next(session, { cursor: first.next_cursor });
    assert.ok(second.next_cursor !== undefined || second.nothing_to_do !== undefined);
  });
});

describe("next_steps: the room of one request", () => {
  it("never overruns a request with little room left, losing no target", async () => {
    for (let used = 0; used <= 46; used += 1) {
      const session = await started();
      const { found, count } = await direct(session, used, { repos: ["ann/app"] });
      assert.ok(count.used <= 50, `used ${used}`);
      assert.deepEqual(found.actions, [], `used ${used}`);
      if (found.next_cursor !== undefined) {
        const fields = fieldsOf(found.next_cursor);
        // The repository is still to check, its usage read goes on, or only its manual
        // Issues are still to be read.
        assert.ok(
          fields.remaining.includes("ann/app") || fields.signals?.repo === "ann/app" ||
          fields.manual.includes("ann/app"));
        assert.equal(fields.clean, true);
        assert.equal(found.nothing_to_do, false);
      } else {
        assert.equal(found.nothing_to_do, true, `used ${used}`);
      }
    }
  });

  it("refuses the /mine ask past the room, so the registration is unread", async () => {
    const session = await started({ installs: [[42, "ann"], [43, "acme"]],
      objects: { 42: everything(), 43: {} } });
    const { found } = await direct(session, 48, { repos: ["ann/app"] });
    assert.ok(found.unchecked.some(({ check, code }) =>
      check === "registered" && code === "SUBREQUESTS_LIMITED"));
    assert.equal(found.nothing_to_do, false);
  });

  it("goes on when the room ends in the middle of a read, such as coverage", async () => {
    const session = await started({
      outOfRoom: (path) => path.endsWith("/repositories"),
    });
    const { found } = await direct(session, 0, { repos: ["ann/app"] });
    const fields = fieldsOf(found.next_cursor!);
    assert.deepEqual(fields.remaining, ["ann/app"]);
    assert.deepEqual(found.unchecked, []);
  });

  it("names the repositories beyond the 100 that one call checks", async () => {
    const names = Array.from({ length: 101 }, (_, i) =>
      `ann/r${String(i).padStart(3, "0")}`);
    const session = await started({
      objects: { 42: { ...everything(), mine: { repos: names, hosts: ["box"] } } },
      covered: { 42: names },
    });
    const { found } = await direct(session, 0);
    const lack = found.unchecked.find(({ check }) => check === "targets")!;
    assert.equal(lack.code, "TOO_MANY");
    assert.equal(found.nothing_to_do, false);
  });

  it("starts the usage read again when the reader has no room", async () => {
    const session = await started({ outOfRoom: (path) => path === "/app" });
    const found = await next(session);
    const fields = fieldsOf(found.next_cursor!);
    assert.equal(fields.signals!.repo, "ann/app");
    assert.equal(fields.signals!.number, 0);
    assert.deepEqual(fields.remaining, []);
    assert.equal(found.nothing_to_do, false);
  });
});

describe("next_steps: more of the limit and the signals", () => {
  it("does not look past three actions of the best rank", async () => {
    const session = await started();
    const four = await next(session, {
      repos: ["acme/a", "beta/a", "gamma/a", "delta/a", "ann/app"],
    });
    assert.deepEqual(
      four.actions.map(({ account }) => account), ["acme", "beta", "gamma"]);
    assert.deepEqual(four.unchecked, []);
    const covers = await started({
      covered: { 42: [] },
      reads: Object.fromEntries(["ann/x", "ann/y", "ann/z"].map((name) =>
        [name, nowNamed(name)])),
    });
    const some = await next(covers, {
      repos: ["acme/a", "ann/x", "ann/y", "ann/z"],
    });
    assert.deepEqual(kinds(some), ["install", "cover", "cover"]);
    assert.deepEqual(some.unchecked, []);
  });

  it("names the earlier stage among roles with equally many retries", async () => {
    const entries = [
      { stage: "review", role: "reviewer", output: 250, retry: 1 },
      { stage: "deliver", role: "writer", output: 250, retry: 1 },
      { stage: "deliver", role: "aider", output: 250, retry: 1 },
      { stage: "shape", role: "shaper", output: 250 },
    ];
    const session = await started({
      usage: [1, 2, 3].map((number) => ({ number, body: usageBody(entries) })),
    });
    const found = await next(session);
    assert.match(
      found.actions[0].draft, /Read the deliver retries.*extend file of the deliver/);
  });

  it("names no extend file for a stage that has no role skill to extend", async () => {
    const entries = [
      { stage: "review", role: "reviewer", output: 250, retry: 1 },
      { stage: "shape", role: "shaper", output: 250 },
    ];
    const session = await started({
      usage: [1, 2, 3].map((number) => ({ number, body: usageBody(entries) })),
    });
    const { draft } = (await next(session)).actions[0];
    assert.match(draft, /extend file of the matching role skill/);
  });

  it("goes on through three parts of one repository's usage", async () => {
    const entries = [
      { stage: "deliver", role: "writer", output: 500 },
      { stage: "review", role: "reviewer", output: 500 },
    ];
    const session = await started({
      usage: Array.from({ length: 25 }, (_, i) => ({
        number: i + 1,
        body: usageBody(entries, 30_000),
      })),
    });
    const all = await parts(session);
    assert.equal(all.length, 3);
    assert.equal(all.at(-1)!.nothing_to_do, true);
  });
});
