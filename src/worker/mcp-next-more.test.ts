// How `next_steps` orders a waiting Issue, a manual one and a missing Proposal, and when
// it says that more actions may exist than the 3 it names.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import "./fake-cloudflare.test.ts";
import { call, rpc } from "./fake-mcp.test.ts";
import {
  everything,
  histories,
  host,
  kinds,
  next,
  type Next,
  node,
  parts,
  pendingBody,
  record,
  said,
  search,
  started,
  usageBody,
  type World,
} from "./fake-next.test.ts";

let logMock: ReturnType<typeof mock.method>;
beforeEach(() => {
  logMock = mock.method(console, "log", () => {});
});
afterEach(() => logMock.mock.restore());

const manualIssue = {
  number: 5,
  title: "A step",
  url: "https://github.com/ann/app/issues/5",
  state: "OPEN",
  body: "",
  repository: { nameWithOwner: "ann/app" },
  labels: { nodes: [] },
  assignees: { nodes: [{ login: "ann" }] },
  issueDependenciesSummary: { blockedBy: 0, blocking: 1 },
};

/** `count` pending Issues of `ann/app` that wait for the user. */
async function waiting(count: number): Promise<World> {
  const stop = [said(1, pendingBody), said(2, await record("needs-person", "person"))];
  const numbers = Array.from({ length: count }, (_, i) => i + 1);
  return {
    search: search(numbers.map((number) => node("ann/app", number))),
    history: histories(...numbers.map(() => stop)),
  };
}

const noProposal = (): World =>
  ({ objects: { 42: { ...everything(), projects: [] } } });

/** Three accounts without the App. */
const uninstalled = ["acme/a", "beta/a", "gamma/a"];

const notice = "Only the 3 most important actions are named. More may exist: others " +
  "were left out, or were not checked because they could not be among these 3.";

const partNotice = "Only the 3 most important actions of this part are named, not of " +
  "the whole check. More may exist: others were left out, or were not checked because " +
  "they could not be among these 3.";

function assertNoNotice(found: Next) {
  assert.equal(found.more_may_exist, false);
  assert.notEqual(found.message, notice);
}

function assertNotice(found: Next, message = notice) {
  assert.equal(found.more_may_exist, true);
  assert.equal(found.message, message);
}

describe("next_steps: what waits for the user before a missing Proposal", () => {
  it("names a waiting Issue, then a manual one, then the Proposal", async () => {
    const found = await next(await started({
      ...await waiting(1),
      ...noProposal(),
      manual: search([manualIssue]),
    }));
    assert.deepEqual(found.actions.map(({ kind, rank }) => [kind, rank]),
      [["pending", 5], ["manual", 6], ["proposal", 7]]);
    // Exactly 3, and nothing left out or skipped.
    assertNoNotice(found);
    assert.equal(found.complete, true);
  });

  it("drops the Proposal, not a waiting Issue, and says so", async () => {
    const found = await next(await started({
      ...await waiting(2),
      ...noProposal(),
      manual: search([manualIssue]),
    }));
    assert.deepEqual(kinds(found), ["pending", "pending", "manual"]);
    assertNotice(found);
    assert.equal(found.complete, true);
    assert.equal(found.nothing_to_do, false);
  });
});

describe("next_steps: saying that more may exist", () => {
  /** `ann/app` without `init` and with an offline station, after one account. */
  const setup: World = {
    objects: {
      42: {
        mine: { repos: [], hosts: ["box"] },
        hosts: [host(false)],
        projects: [],
      },
    },
  };

  it("says it when 3 setup actions leave a check unread, pending Issue or not",
    async () => {
      for (const world of [setup, { ...await waiting(1), ...setup }]) {
        const session = await started(world);
        const found = await next(session, { repos: ["acme/a", "ann/app"] });
        assert.deepEqual(kinds(found), ["install", "init", "station"]);
        assertNotice(found);
        assert.deepEqual(found.unchecked, []);
        assert.equal(session.made.filter((path) => path === "graphql").length, 0);
      }
    });

  it("does not say it with fewer than 3 actions", async () => {
    const session = await started();
    assertNoNotice(await next(session, { repos: ["acme/a", "beta/a"] }));
    assertNoNotice(await next(session));
  });

  it("does not say it with exactly 3 and nothing left out or skipped", async () => {
    const session = await started();
    // Another repository of an account already named is no skipped check, and there is
    // no repository whose manual Issues would be read.
    for (const repos of [uninstalled, [...uninstalled, "acme/b"]]) {
      const found = await next(session, { repos });
      assert.equal(found.actions.length, 3);
      assertNoNotice(found);
    }
  });

  it("says it when 3 actions leave the manual Issues unread", async () => {
    const session = await started({
      ...await waiting(3),
      manual: search([manualIssue]),
    });
    const found = await next(session);
    assert.deepEqual(kinds(found), ["pending", "pending", "pending"]);
    assertNotice(found);
  });

  it("says it in a part that goes on with a usage read and drops an action", async () => {
    const entries = [{ stage: "deliver", role: "writer", output: 500, retry: 300 }];
    const session = await started({
      manual: search([manualIssue]),
      usage: Array.from({ length: 25 }, (_, i) => ({
        number: i + 1,
        body: usageBody(entries, 30_000),
      })),
    });
    const all = await parts(session);
    assert.ok(all.length > 1, "several parts");
    assert.deepEqual(kinds(all.at(-1)!), ["manual", "repeat", "retries"]);
    assertNotice(all.at(-1)!, partNotice);
    all.slice(0, -1).forEach(assertNoNotice);
  });

  it("limits it to the part in a part that goes on", async () => {
    let full = true;
    const session = await started({
      ...await waiting(4),
      installs: [[42, "ann"], [43, "acme"]],
      objects: { 42: everything(), 43: {} },
      outOfRoom: (path) => full && path === "/user/installations/43/repositories",
    });
    const found = await next(session, { repos: ["ann/app", "acme/app"] });
    full = false;
    assert.ok(found.next_cursor, "goes on");
    assertNotice(found, partNotice);
  });

  it("keeps the whole-check sentence in one call with something unchecked", async () => {
    const session = await started({
      ...await waiting(4),
      objects: { 42: { ...everything(), hosts: "failed" } },
    });
    const found = await next(session, { repos: ["ann/app"] });
    assert.equal(found.next_cursor, undefined);
    assert.equal(found.complete, false);
    assertNotice(found);
  });

  it("tells a client how to treat it, also when parts are merged", async () => {
    const session = await started();
    const answer = await rpc(session.h, session.access, call("tools/list"));
    const { result } = await answer.json() as {
      result: { tools: Array<{ name: string; description: string }> };
    };
    const { description } = result.tools.find(({ name }) => name === "next_steps")!;
    assert.match(description, /`more_may_exist: true` means/);
    assert.match(description,
      /any part has `more_may_exist: true` or when merging left out an action/);
    assert.match(description,
      /most important ones of that part, the last part included, not of the whole check/);
  });
});
