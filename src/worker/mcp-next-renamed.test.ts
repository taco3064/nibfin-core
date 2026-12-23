// What `next_steps` does with the name a repository had before a rename.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import "./fake-cloudflare.test.ts";
import {
  checks,
  direct,
  everything,
  fieldsOf,
  kinds,
  next,
  type Next,
  nowNamed,
  type Obj,
  started,
  type World,
} from "./fake-next.test.ts";

let logMock: ReturnType<typeof mock.method>;
beforeEach(() => {
  logMock = mock.method(console, "log", () => {});
});
afterEach(() => logMock.mock.restore());

/** `ann/app` is the current name of `ann/old` and `ann/older`. */
const reads = {
  "ann/old": nowNamed("ann/app"),
  "ann/older": nowNamed("ann/app"),
};

/** `everything()` with these repositories registered. */
const registered = (...repos: string[]): Record<number, Obj> =>
  ({ 42: { ...everything(), mine: { repos, hosts: ["box"] } } });

const readsOf = (made: string[]) => made.filter((call) => call.startsWith("GET /repos/"));

const listings = (made: string[]) =>
  made.filter((call) => call.endsWith("/repositories"));

const quiet = (found: Next) => {
  assert.deepEqual(
    [found.actions, found.unchecked, found.unreadable], [[], [], []]);
  assert.equal(found.nothing_to_do, true);
};

describe("next_steps: a renamed repository", () => {
  it("adds nothing for an old name beside the current one, in any order", async () => {
    for (const repos of [["ann/old", "ann/app"], ["ann/app", "ann/OLD"]]) {
      const session = await started({ reads, objects: registered(...repos) });
      quiet(await next(session, { repos }));
      quiet(await next(session));
    }
  });

  it("checks an old name alone under the current one", async () => {
    const session = await started({ reads, objects: registered("ann/old") });
    for (const args of [{}, { repos: ["ann/old"] }]) {
      const found = await next(session, args);
      assert.deepEqual(kinds(found), ["init"]);
      assert.equal(found.actions[0].repo, "ann/app");
      assert.doesNotMatch(JSON.stringify(found), /ann\/old/);
    }
    quiet(await next(
      await started({ reads, objects: registered("ann/app") }), { repos: ["ann/old"] }));
  });

  it("checks two old names of one repository once", async () => {
    const session = await started({ reads, covered: { 42: ["ann/app"] } });
    const found = await next(session, { repos: ["ann/old", "ann/older"] });
    quiet(found);
    assert.equal(session.asked[42].filter((path) => path === "/hosts").length, 1);
    // The shared read, then the one for the current name alone.
    assert.equal(listings(session.made).length, 2);
  });

  it("uses the installation of a current name's other owner", async () => {
    const moved = { "ann/old": nowNamed("acme/app") };
    const session = await started({
      reads: moved,
      installs: [[42, "ann"], [43, "acme"]],
      covered: { 42: [], 43: ["acme/app"] },
      objects: {
        42: everything(),
        43: {
          ...everything(),
          mine: { repos: ["acme/app"], hosts: ["box"] },
          projects: [{ repos: [{ name: "acme/app" }], latest: 1 }],
        },
      },
    });
    quiet(await next(session, { repos: ["ann/old"] }));
    const without = await started({ reads: moved, covered: { 42: [] } });
    const found = await next(without, { repos: ["ann/old"] });
    assert.deepEqual(kinds(found), ["install"]);
    assert.equal(found.actions[0].account, "acme");
  });

  it("names the current name when that one is really not covered", async () => {
    const session = await started({ reads, covered: { 42: [] } });
    const found = await next(session, { repos: ["ann/old"] });
    assert.deepEqual(kinds(found), ["cover"]);
    assert.equal(found.actions[0].repo, "ann/app");
    assert.deepEqual(found.unreadable.map(({ repo }) => repo), ["ann/app"]);
    assert.doesNotMatch(JSON.stringify(found), /ann\/old/);
    // The current name is read no second time.
    assert.deepEqual(readsOf(session.made), ["GET /repos/ann/old"]);
  });

  it("keeps the answer for a name GitHub does not find or answers as it is", async () => {
    const same: World["reads"][] = [{}, { "ann/gone": nowNamed("Ann/Gone") }];
    for (const read of same) {
      const session = await started({ reads: read });
      const found = await next(session, { repos: ["ann/gone"] });
      assert.deepEqual(kinds(found), ["cover"]);
      assert.equal(found.actions[0].repo, "ann/gone");
      assert.deepEqual(found.unreadable.map(({ repo }) => repo), ["ann/gone"]);
    }
  });

  it("reports a name it could not read as unread, never guessed", async () => {
    const session = await started({ reads: { "ann/old": { status: 500 } } });
    const found = await next(session, { repos: ["ann/old"] });
    assert.deepEqual([found.actions, found.unreadable], [[], []]);
    assert.deepEqual(checks(found), ["cover"]);
    assert.equal(found.unchecked[0].repo, "ann/old");
    assert.equal(found.unchecked[0].code, "GITHUB_UNAVAILABLE");
    assert.equal(found.nothing_to_do, false);
  });

  it("finds by id the Proposal of a project that stored the old name", async () => {
    const stored = (id: number): World => ({
      reads,
      objects: {
        42: {
          ...everything(),
          projects: [{ repos: [{ id, name: "ann/old" }], latest: 1 }],
        },
      },
    });
    // The covered list gives `ann/app` the id 1.
    quiet(await next(await started(stored(1)), { repos: ["ann/app"] }));
    quiet(await next(await started(stored(1)), { repos: ["ann/old"] }));
    const other = await next(await started(stored(9)), { repos: ["ann/app"] });
    assert.deepEqual(kinds(other), ["proposal"]);
  });

  it("goes on with the current name when the room ends, losing no target", async () => {
    let resolved = 0;
    for (let used = 0; used <= 48; used += 1) {
      const session = await started({ reads });
      const { found, count } = await direct(session, used, { repos: ["ann/old"] });
      assert.ok(count.used <= 50, `used ${used}`);
      assert.deepEqual(found.actions, [], `used ${used}`);
      if (found.next_cursor === undefined) {
        assert.equal(found.nothing_to_do, true, `used ${used}`);
        continue;
      }
      const fields = fieldsOf(found.next_cursor);
      const read = readsOf(session.made).length > 0;
      const left = [...fields.remaining, fields.signals?.repo].filter(Boolean);
      if (found.unchecked.length === 0) {
        assert.deepEqual(left, [read ? "ann/app" : "ann/old"], `used ${used}`);
        resolved += read && fields.remaining.length > 0 ? 1 : 0;
      }
    }
    assert.ok(resolved > 0, "a call stopped after resolving the name");
  });
});
