// What `next_steps` does with manual Issues, the work only the user can do, that can be
// done now.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import "./fake-cloudflare.test.ts";
import {
  checks,
  direct,
  everything,
  fieldsOf,
  histories,
  host,
  kinds,
  next,
  type Next,
  node,
  nowNamed,
  type Obj,
  parts,
  pendingBody,
  record,
  said,
  search,
  type Session,
  started,
  tool,
  usageBody,
  type World,
} from "./fake-next.test.ts";
import { OutOfRoom } from "./subrequests.ts";

const { cursorOf } = await import("./tool-cursor.ts");

let logMock: ReturnType<typeof mock.method>;
beforeEach(() => {
  logMock = mock.method(console, "log", () => {});
});
afterEach(() => logMock.mock.restore());

interface Extra {
  repo?: string;
  labels?: string[];
  blockedBy?: number;
  blocking?: number;
}

/** A manual Issue as its search answers it; by default one open Issue waits for it. */
const manual = (
  number: number,
  { repo = "ann/app", labels = [], blockedBy = 0, blocking = 1 }: Extra = {},
) => ({
  number,
  title: `SECRET-TITLE ${number}`,
  url: `https://github.com/${repo}/issues/${number}`,
  state: "OPEN",
  body: "SECRET-BODY",
  repository: { nameWithOwner: repo },
  labels: { nodes: labels.map((name) => ({ name })) },
  assignees: { nodes: [{ login: "ann" }] },
  issueDependenciesSummary: { blockedBy, blocking },
});

/** Searches for manual Issues made so far, told apart by their `ISSUE_ADVANCED` query. */
function searched(session: Session): () => number {
  let count = 0;
  const answer = session.h.deps.fetch;
  session.h.deps.fetch = (input, init) => {
    count += (init?.body as string | undefined)?.includes("ISSUE_ADVANCED") ? 1 : 0;
    return answer(input, init);
  };
  return () => count;
}

/** `session` whose reads of the signed-in user answer `status`. */
function userFails(session: Session, status: number) {
  const answer = session.h.deps.fetch;
  session.h.deps.fetch = (input, init) =>
    new URL(input as string).pathname === "/user"
      ? Promise.resolve(new Response("{}", { status }))
      : answer(input, init);
}

const manualActions = (found: Next[]) =>
  found.flatMap((part) => part.actions).filter(({ kind }) => kind === "manual");

/** A cursor that holds only the check of manual Issues. */
const onlyManual = (over: object = {}) =>
  cursorOf({ remaining: [], clean: true, manual: ["ann/app"], ...over });

/** One installation per repository, so that no call reads them all. */
const chain = (count: number): World => {
  const installs = Array.from({ length: count }, (_, i): [number, string] =>
    i === 0 ? [42, "ann"] : [42 + i, `o${42 + i}`]);
  return {
    installs,
    objects: Object.fromEntries(installs.map(([id, login]): [number, Obj] => [id, {
      mine: { repos: [`${login}/app`], hosts: ["box"] },
      hosts: [host()],
      projects: [{ repos: [{ name: `${login}/app` }], latest: 1 }],
    }])),
    covered: Object.fromEntries(installs.map(([id, login]) => [id, [`${login}/app`]])),
  };
};

describe("next_steps: manual Issues", () => {
  it("names the one that can be done now, with a draft and no Issue text", async () => {
    const session = await started({ manual: search([manual(5, { blocking: 3 })]) });
    const found = await next(session);
    assert.deepEqual(found.actions, [{
      kind: "manual",
      rank: 7,
      repo: "ann/app",
      reason: "ann/app#5 is work only you can do, and it can be done now. " +
        "3 open Issues wait for it.",
      draft: 'Say to Claude: "Read ann/app#5 and guide me through it step by step. ' +
        "I do the steps myself. Do not ask me to paste a password, token or other " +
        'secret into this conversation."',
    }]);
    assert.equal(found.nothing_to_do, false);
    assert.equal(found.complete, true);
    assert.doesNotMatch(JSON.stringify(found), /SECRET-|R\d+\.\d+/);
  });

  it("names the one most Issues wait for and counts the other ready ones", async () => {
    const two = await next(await started({ manual: search([
      manual(1), manual(2, { blocking: 4 }), manual(3, { blocking: 9, blockedBy: 1 }),
    ]) }));
    assert.equal(two.actions[0].reason, "ann/app#2 is work only you can do, and it " +
      "can be done now. 4 open Issues wait for it. 1 other manual Issue can be done " +
      "now too.");
    const three = await next(await started({ manual: search(
      [manual(3), manual(1), manual(2)]) }));
    assert.equal(three.actions[0].reason, "ann/app#1 is work only you can do, and it " +
      "can be done now. 1 open Issue waits for it. 2 other manual Issues can be done " +
      "now too.");
    const none = await next(await started({ manual: search([{
      ...manual(4, { blocking: 0 }),
      body: "## What to do\nx\n## Why a person\ny\n## When done\nz\n",
    }]) }));
    assert.match(none.actions[0].reason, /No open Issue waits for it\.$/);
  });

  it("says nothing of those that still wait", async () => {
    const found = await next(await started({ manual: search([
      manual(1, { blockedBy: 1 }),
      manual(2, { labels: ["pending"] }),
      manual(3, { labels: ["pause"] }),
    ]) }));
    assert.deepEqual([found.actions, found.unchecked], [[], []]);
    assert.equal(found.nothing_to_do, true);
  });

  it("comes after a waiting Issue and before a missing repository", async () => {
    const session = await started({
      manual: search([manual(5)]),
      search: search([node("ann/app", 1)]),
      history: histories(
        [said(1, pendingBody), said(2, await record("needs-person", "person"))]),
    });
    const found = await next(session, { repos: ["ann/gone", "ann/app"] });
    assert.deepEqual(kinds(found), ["pending", "manual", "missing"]);
    // Three repositories GitHub does not find do not hide it.
    const gone = await next(session,
      { repos: ["ann/a", "ann/b", "ann/c", "ann/app"] });
    assert.deepEqual(kinds(gone), ["pending", "manual", "missing"]);
  });

  it("counts only the repositories asked for that the user registered", async () => {
    const session = await started({ manual: search([manual(5)]) });
    const count = searched(session);
    const found = await next(session, { repos: ["ann/other"] });
    assert.deepEqual(kinds(found), ["init", "proposal"]);
    assert.equal(count(), 0);
    const elsewhere = await started({
      manual: search([manual(5, { repo: "ann/other" })]),
    });
    assert.equal((await next(elsewhere, { repos: ["ann/app"] })).nothing_to_do, true);
  });

  it("is not read when three more important actions are kept", async () => {
    const session = await started({ manual: { status: 500 } });
    const count = searched(session);
    const found = await next(session,
      { repos: ["ann/app", "acme/a", "beta/a", "gamma/a"] });
    assert.deepEqual(kinds(found), ["install", "install", "install"]);
    assert.deepEqual(found.unchecked, []);
    assert.equal(found.next_cursor, undefined);
    assert.equal(count(), 0);
  });

  it("names unread registrations", async () => {
    const found = await next(
      await started({ objects: { 42: { ...everything(), mine: "timeout" } } }),
      { repos: ["ann/app"] });
    assert.deepEqual(checks(found), ["registered", "manual", "init"]);
    assert.equal(found.unchecked[1].repo, "ann/app");
    assert.equal(found.unchecked[1].code, "REGISTRATIONS_UNREAD");
  });

  it("names a failed read and keeps the actions already found", async () => {
    const session = await started({
      manual: { status: 500 },
      objects: { 42: { ...everything(), projects: [] } },
    });
    const found = await next(session);
    assert.deepEqual(kinds(found), ["proposal"]);
    assert.deepEqual(found.unchecked.map(({ repo, check, code }) =>
      [repo, check, code]), [[undefined, "manual", "GITHUB_UNAVAILABLE"]]);
    assert.equal(found.complete, false);
    assert.equal(found.nothing_to_do, false);
  });

  it("names a failed read of the user, and ends on a refused token", async () => {
    const session = await started({ manual: search([manual(5)]) });
    userFails(session, 500);
    const found = await next(session, { cursor: onlyManual() });
    assert.deepEqual(checks(found), ["manual"]);
    assert.equal(found.nothing_to_do, false);
    const refused = await started({ manual: { status: 401 } });
    assert.equal((await tool(refused, { cursor: onlyManual() })).status, 401);
  });

  it("says that more may exist when the read was cut", async () => {
    const some = await next(await started({ manual: search([manual(5)], true) }));
    assert.match(some.actions[0].reason,
      /Not all manual Issues were read, so more may exist\.$/);
    assert.deepEqual(some.unchecked.map(({ check, code }) => [check, code]),
      [["manual", "ISSUES_TRUNCATED"]]);
    const none = await next(await started({ manual: search([], true) }));
    assert.deepEqual(none.actions, []);
    assert.deepEqual(checks(none), ["manual"]);
    assert.equal(none.nothing_to_do, false);
  });

  it("counts a renamed repository under its current name", async () => {
    const session = await started({
      reads: { "ann/old": nowNamed("ann/app") },
      manual: search([manual(5)]),
    });
    const found = await next(session, { repos: ["ann/old"] });
    assert.deepEqual(kinds(found), ["manual"]);
    assert.equal(found.actions[0].repo, "ann/app");
  });

  it("gives it once, over all repositories, when the answer is in parts", async () => {
    const session = await started({ ...chain(6), manual: search([
      manual(1),
      manual(2, { repo: "o47/app", blocking: 3 }),
      manual(3, { repo: "o45/app" }),
    ]) });
    const count = searched(session);
    const all = await parts(session);
    assert.ok(all.length > 1, "several parts");
    assert.equal(count(), 1);
    const [action, ...more] = manualActions(all);
    assert.deepEqual(more, []);
    assert.equal(action.repo, "o47/app");
    assert.match(action.reason, /2 other manual Issues/);
    assert.ok(all.slice(0, -1).every((part) => !part.nothing_to_do));
  });

  it("is read after a usage read that ends in a later part", async () => {
    const entries = [{ stage: "deliver", role: "writer", output: 500 }];
    const session = await started({
      manual: search([manual(5)]),
      usage: Array.from({ length: 25 }, (_, i) => ({
        number: i + 1,
        body: usageBody(entries, 30_000),
      })),
    });
    const count = searched(session);
    const all = await parts(session);
    assert.ok(all.length > 1);
    assert.equal(count(), 1);
    assert.deepEqual(kinds(all.at(-1)!), ["manual", "cost"]);
    assert.deepEqual(manualActions(all.slice(0, -1)), []);
  });

  it("is made by the next part when a request has no room for it", async () => {
    let handedOn = 0;
    for (let used = 0; used <= 50; used += 1) {
      const session = await started({ manual: search([manual(5)]) });
      const { found, count } =
        await direct(session, used, { cursor: onlyManual({ clean: true }) });
      assert.ok(count.used <= 50, `used ${used}`);
      if (found.next_cursor === undefined) {
        assert.deepEqual(kinds(found), ["manual"], `used ${used}`);
        continue;
      }
      handedOn += 1;
      assert.equal(found.nothing_to_do, false);
      assert.deepEqual(fieldsOf(found.next_cursor).manual, ["ann/app"]);
      assert.deepEqual(kinds(await next(session, { cursor: found.next_cursor })),
        ["manual"]);
    }
    assert.ok(handedOn > 0);
  });

  it("is handed on when the room ends during a read", async () => {
    for (const path of ["/user", "/graphql"]) {
      let full = false;
      const session = await started({ outOfRoom: (what) => full && what === path });
      full = true;
      const found = await next(session, { cursor: onlyManual() });
      assert.deepEqual(found.unchecked, [], path);
      assert.deepEqual(fieldsOf(found.next_cursor!).manual, ["ann/app"], path);
      assert.equal(found.nothing_to_do, false);
    }
  });

  it("is handed on by a first part whose room ends at the read", async () => {
    const session = await started({ manual: search([manual(5)]) });
    let full = true;
    const answer = session.h.deps.fetch;
    session.h.deps.fetch = (input, init) => {
      if (full && (init?.body as string | undefined)?.includes("ISSUE_ADVANCED")) {
        throw new OutOfRoom();
      }
      return answer(input, init);
    };
    const first = await next(session);
    assert.deepEqual([first.actions, first.unchecked], [[], []]);
    assert.equal(first.nothing_to_do, false);
    const fields = fieldsOf(first.next_cursor!);
    assert.deepEqual(
      [fields.remaining, fields.manual, fields.signals], [[], ["ann/app"], undefined]);
    full = false;
    assert.deepEqual(kinds(await next(session, { cursor: first.next_cursor })),
      ["manual"]);
  });
});
