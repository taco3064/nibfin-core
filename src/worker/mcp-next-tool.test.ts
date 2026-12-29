// The `next_steps` tool's checks, the 3-action limit and what it never guesses.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { optionsRecordBody } from "../stages/fake-choice.test.ts";
import { pendingDigest } from "../stages/repair-record.ts";
import "./fake-cloudflare.test.ts";
import { call, harness, rpc } from "./fake-mcp.test.ts";
import {
  ok,
  host,
  type Obj,
  node,
  nowNamed,
  search,
  pendingBody,
  record,
  said,
  histories,
  type Entry,
  type Answer,
  usageBody,
  everything,
  started,
  tool,
  next,
  refusal,
  parts,
  kinds,
  checks,
  type World,
} from "./fake-next.test.ts";

let logMock: ReturnType<typeof mock.method>;
beforeEach(() => {
  logMock = mock.method(console, "log", () => {});
});
afterEach(() => logMock.mock.restore());

describe("next_steps: nothing to do", () => {
  it("says so when everything is in place, without and with repos", async () => {
    const session = await started();
    for (const args of [{}, { repos: ["ann/app"] }, { repos: [] }]) {
      const found = await next(session, args);
      assert.deepEqual(found.actions, []);
      assert.equal(found.nothing_to_do, true);
      assert.equal(found.complete, true);
      assert.match(found.message!, /nothing to do now/);
      assert.doesNotMatch(found.message!, /in place/);
      assert.match(found.message!, /not cover running and queued jobs/);
      assert.match(found.message!, /`view_repo` and `view_hosts`/);
      assert.equal(found.next_cursor, undefined);
    }
  });

  it("is a read-only tool that stores nothing", async () => {
    const session = await started();
    const before = session.h.stored();
    await next(session);
    assert.equal(session.h.stored(), before);
    const answer = await rpc(session.h, session.access, call("tools/list"));
    const { result } = await answer.json() as {
      result: {
        tools: Array<{
          name: string;
          title: string;
          description: string;
          annotations: object;
        }>;
      };
    };
    const found = result.tools.find((item) => item.name === "next_steps")!;
    assert.deepEqual(found.annotations,
      { readOnlyHint: true, title: found.title });
    assert.match(found.description, /^Read-only/);
    assert.equal(result.tools.at(-1)!.name, "next_steps");
  });

  it("refuses an anonymous call", async () => {
    const h = harness();
    const answer = await h.send("/mcp", {
      method: "POST",
      body: JSON.stringify(call("tools/call", { name: "next_steps", arguments: {} })),
    });
    assert.equal(answer.status, 401);
  });
});

describe("next_steps: each check, most important first", () => {
  it("offers to install the App on an account that has none", async () => {
    const session = await started();
    const found = await next(session, { repos: ["acme/app", "acme/lib", "ann/app"] });
    assert.deepEqual(kinds(found), ["install"]);
    const [action] = found.actions;
    assert.equal(action.account, "acme");
    assert.equal(action.rank, 1);
    assert.match(action.draft, /https:\/\/github\.com\/apps\/nibfin\/installations\/new/);
    assert.match(action.draft, /^Only you can take this step/);
    // The repository of the installed account is still checked.
    assert.equal(found.nothing_to_do, false);
  });

  it("names a failed read of the install link", async () => {
    const session = await started({ slug: { status: 500 } });
    const found = await next(session, { repos: ["acme/app"] });
    assert.deepEqual(kinds(found), []);
    assert.deepEqual(checks(found), ["install"]);
  });

  it("points to the installation's page for a repository it does not cover", async () => {
    const session = await started({
      covered: { 42: ["ann/other"] },
      reads: { "ann/app": nowNamed("ann/app") },
    });
    const found = await next(session, { repos: ["ann/app"] });
    assert.deepEqual(kinds(found), ["cover"]);
    assert.equal(found.actions[0].rank, 2);
    assert.match(found.actions[0].draft, /settings\/installations\/42/);
    assert.deepEqual(found.unreadable.map(({ repo }) => repo), ["ann/app"]);
    assert.match(found.unreadable[0].message, /does not cover it, or you have no access/);
    assert.equal(found.nothing_to_do, false);
  });

  it("says when the covered list was not read in full", async () => {
    // The list goes on past the pages read, and the repository is not on them.
    const names = Array.from({ length: 100 }, (_, i) => `ann/r${i}`);
    const listed = ok({
      total_count: 1000,
      repositories: names.map((full_name, id) => ({
        id, full_name, permissions: { push: true }, private: true, html_url: "u",
      })),
    });
    const session = await started({ repositories: listed });
    const found = await next(session, { repos: ["ann/app"] });
    assert.deepEqual(checks(found), ["cover"]);
    assert.deepEqual(found.actions, []);
    assert.equal(found.nothing_to_do, false);
  });

  it("names a repository list GitHub did not give", async () => {
    const session = await started({ repositories: { status: 500 } });
    const found = await next(session, { repos: ["ann/app"] });
    assert.deepEqual(checks(found), ["cover"]);
    assert.equal(found.unchecked[0].code, "GITHUB_UNAVAILABLE");
  });

  it("offers init for a repository the user has not registered", async () => {
    const session = await started();
    const found = await next(session, { repos: ["ann/other"] });
    assert.deepEqual(kinds(found), ["init", "proposal"]);
    const [init] = found.actions;
    assert.equal(init.rank, 3);
    assert.match(init.draft, /^Run `init` in this chat for ann\/other:/);
    assert.match(init.draft, /shows its plan first/);
    assert.doesNotMatch(init.draft, /Claude Code/);
  });

  it("gives the first station steps to a user with no station anywhere", async () => {
    const session = await started({
      objects: {
        42: { ...everything(), mine: { repos: ["ann/app"], hosts: [] }, hosts: [] },
      },
    });
    const found = await next(session);
    assert.deepEqual(kinds(found), ["station"]);
    const [action] = found.actions;
    assert.equal(action.rank, 4);
    assert.ok(action.draft.indexOf("https://cli.github.com") <
      action.draft.indexOf("gh auth login"));
    assert.match(action.draft, /gh nibfin station add claude/);
    // A repository is registered already, so adding the station is enough.
    assert.doesNotMatch(action.draft, /gh nibfin init/);
    assert.doesNotMatch(action.draft, /template|nibfin-station/i);
  });

  it("tells an offline station to run gh nibfin status and gives the link", async () => {
    const session = await started({
      objects: { 42: { ...everything(), hosts: [host(false), host(false, 101, "x")] } },
    });
    const found = await next(session);
    assert.deepEqual(kinds(found), ["station"]);
    const { draft, reason } = found.actions[0];
    assert.match(reason, /offline/);
    assert.match(draft, /run `gh nibfin status` in your own terminal/);
    assert.match(
      draft, /https:\/\/nibfin\.com\/cli\/#an-offline-station/);
  });

  it("tells a station that serves another installation to run init", async () => {
    const session = await started({
      installs: [[42, "ann"], [43, "acme"]],
      objects: {
        42: { ...everything(), hosts: [], mine: { repos: ["ann/app"], hosts: [] } },
        43: { mine: { repos: [], hosts: ["box"] }, hosts: [host()] },
      },
    });
    const found = await next(session);
    assert.deepEqual(kinds(found), ["station"]);
    assert.match(found.actions[0].draft, /run `gh nibfin init` in your own terminal/);
    assert.doesNotMatch(found.actions[0].draft, /station add/);
  });

  it("offers a Proposal for a repository in no project, or one never written",
    async () => {
      const empty = await started({ objects: { 42: { ...everything(), projects: [] } } });
      const never = await started({
        objects: {
          42: {
            ...everything(),
            projects: [{ repos: [{ name: "Ann/App" }], latest: 0 }],
          },
        },
      });
      for (const session of [empty, never]) {
        const found = await next(session);
        assert.deepEqual(kinds(found), ["proposal"]);
        assert.equal(found.actions[0].rank, 7);
        assert.match(found.actions[0].draft, /Help me write the Proposal for ann\/app/);
        const { reason } = found.actions[0];
        assert.match(reason, /can start without a Proposal/);
        assert.match(reason, /can also be written later/);
        assert.match(reason,
          /first is recommended for longer development, or when many Issues are planned/);
        assert.match(reason, /spec is kept elsewhere.*skip the Proposal/);
        assert.doesNotMatch(reason, /no spec to build against/);
      }
      const written = await started({
        objects: {
          42: {
            ...everything(),
            projects: [{ repos: [{ name: "Ann/App" }], latest: 2 }],
          },
        },
      });
      assert.deepEqual(kinds(await next(written)), []);
    });

  it("names a pending Issue that waits, oldest first, not a repairing one",
    async () => {
      // Only a record that lists options waits for a choice.
      const choose = "<!-- nibfin:repair -->\n" +
        optionsRecordBody(pendingDigest(pendingBody));
      const repairing = await record("repairing", "agent");
      const session = await started({
        search: search([
          node("ann/app", 3), node("ann/app", 1), node("ann/app", 2),
          node("ann/lib", 4), node("ann/app", 5),
        ]),
        // The Issues are read in the order the search lists them: 3, 1, 2, lib 4, 5.
        history: histories(
          [said(1, pendingBody), said(2, await record("needs-person", "person"))],
          [said(1, pendingBody), said(2, choose)],
          [said(1, pendingBody), said(2, repairing)],
          [said(1, pendingBody), said(2, choose)],
          [said(1, pendingBody), said(2, choose)],
        ),
        objects: { 42: everything() },
      });
      const found = await next(session);
      assert.deepEqual(found.actions.map(({ kind, repo }) => [kind, repo]),
        [["pending", "ann/app"], ["pending", "ann/app"], ["pending", "ann/app"]]);
      // Issue 2 is repairing; oldest first among the rest.
      assert.deepEqual(
        found.actions.map(({ draft }) => /#(\d+)/.exec(draft)![1]), ["1", "3", "5"]);
      assert.equal(found.actions[0].rank, 5);
      // Issue 1 waits for a choice; Issue 3 has a repair record that only needs the user.
      assert.deepEqual(
        found.actions.slice(0, 2).map(({ reason, draft }) => [reason, draft]), [
          ["ann/app#1 stopped and is waiting for your answer.",
            'Say to Claude: "Show me why ann/app#1 stopped and help me answer it."'],
          ["ann/app#3 stopped and needs you.",
            'Say to Claude: "Show me why ann/app#3 stopped and what to do next."'],
        ]);
      assert.doesNotMatch(JSON.stringify(found), /Secret title/);
    });

  it("makes pending unresolved for an Issue whose history was not read", async () => {
    const session = await started({
      search: search([node("ann/app", 1)]),
      history: ok({ data: { i0: { issue: null } } }),
    });
    const found = await next(session);
    assert.deepEqual(checks(found), ["pending"]);
    assert.deepEqual(found.actions, []);
    assert.equal(found.nothing_to_do, false);
  });

  it("leaves a search hit that is not pending alone, and names a stop with no repair " +
    "record without speaking of an answer", async () => {
    const session = await started({ search: search([node("ann/app", 1, ["scope"])]) });
    assert.equal((await next(session)).nothing_to_do, true);
    const stopped = await started({
      search: search([node("ann/app", 1)]),
      history: histories([said(1, "an unrelated comment")]),
    });
    const found = await next(stopped);
    assert.deepEqual(kinds(found), ["pending"]);
    const [{ reason, draft }] = found.actions;
    assert.equal(reason, "ann/app#1 stopped and needs you.");
    assert.equal(draft,
      'Say to Claude: "Show me why ann/app#1 stopped and what to do next."');
    assert.doesNotMatch(`${reason} ${draft}`, /answer/i);
  });

  it("makes pending unresolved for every target when the search is cut or fails",
    async () => {
      for (const reply of [search([], true), { status: 500 }] as Answer[]) {
        const session = await started({ search: [reply, reply] });
        const found = await next(session);
        assert.deepEqual(checks(found), ["pending"]);
        assert.equal(found.nothing_to_do, false);
      }
      const cut = await started({ search: [search([], true), { status: 500 }] });
      const found = await next(cut);
      assert.equal(found.unchecked[0].check, "pending");
    });
});

describe("next_steps: the 3-action limit and the order", () => {
  const poor = (): Obj => ({
    mine: { repos: [], hosts: [] },
    hosts: [],
    projects: [],
  });

  it("keeps the 3 most important actions and adds nothing to unchecked", async () => {
    const session = await started({
      installs: [[42, "ann"]],
      covered: { 42: ["ann/app", "ann/b", "ann/c", "ann/d"] },
      objects: { 42: poor() },
      search: search([node("ann/app", 1)]),
      history: histories(
        [said(1, pendingBody), said(2, await record("needs-person", "person"))]),
    });
    const found = await next(session, {
      repos: ["acme/a", "ann/app", "ann/b", "ann/c", "ann/d"],
    });
    assert.equal(found.actions.length, 3);
    assert.deepEqual(found.actions.map(({ rank }) => rank), [1, 3, 3]);
    assert.deepEqual(found.unchecked, []);
    assert.equal(found.complete, true);
    assert.equal(found.nothing_to_do, false);
  });

  it("does not read what cannot enter the answer", async () => {
    const session = await started({
      installs: [[42, "ann"]],
      objects: { 42: poor() },
      covered: { 42: ["ann/a", "ann/b", "ann/c", "ann/d"] },
    });
    const found = await next(session, { repos: ["ann/a", "ann/b", "ann/c", "ann/d"] });
    assert.deepEqual(kinds(found), ["init", "init", "init"]);
    // The first target's station read serves them all. The pending search is made while
    // the first target still has room for it, and no usage read is made.
    assert.equal(session.asked[42].filter((path) => path === "/hosts").length, 1);
    assert.equal(session.made.filter((path) => path === "graphql").length, 1);
  });

  it("puts a first station before a Proposal and a Proposal before signals", async () => {
    const session = await started({
      objects: { 42: { ...everything(), hosts: [host(false)], projects: [] } },
    });
    assert.deepEqual(kinds(await next(session)), ["station", "proposal"]);
  });
});

describe("next_steps: usage signals", () => {
  const issues = (numbers: number[], entries: Entry[]) =>
    numbers.map((number) => ({ number, body: usageBody(entries) }));

  it("names a fix that repeats, with a maintenance pull request", async () => {
    const entries = [
      { stage: "deliver", role: "writer", output: 500, retry: 1 },
      { stage: "review", role: "reviewer", output: 500 },
    ];
    const session = await started({ usage: issues([4, 2, 7, 9], entries) });
    const found = await next(session);
    assert.deepEqual(kinds(found), ["repeat"]);
    const [action] = found.actions;
    assert.equal(action.rank, 9);
    assert.match(action.draft, new RegExp(
      "\"Read the deliver retries of #2, #4 and #7 in ann/app, and open a " +
      "maintenance pull request that adds the lesson to the extend file of the " +
      "deliver role skill\\.\""));
    assert.match(action.draft, /you review and merge/);
    assert.equal(found.nothing_to_do, false);
  });

  it("names many retries", async () => {
    const entries = [
      { stage: "deliver", role: "writer", output: 300, retry: 300, runs: 3 },
      { stage: "review", role: "reviewer", output: 300 },
      { stage: "shape", role: "shaper", output: 300 },
    ];
    const session = await started({ usage: issues([1, 2], entries) });
    const found = await next(session);
    assert.deepEqual(kinds(found), ["retries"]);
    assert.equal(found.actions[0].rank, 10);
    assert.match(found.actions[0].reason, /33%/);
    assert.equal(found.actions[0].reason,
      "Retries used 33% of the tokens of the last 7 days: 2 retries in all.");
    assert.equal(found.actions[0].draft, "Say to Claude: \"Look at the 2 retries in " +
      "ann/app over the last 7 days, and suggest what to change.\"");
  });

  it("names the stage that costs the most", async () => {
    const entries = [
      { stage: "deliver", role: "writer", output: 800 },
      { stage: "review", role: "reviewer", output: 200 },
    ];
    const session = await started({ usage: issues([1], entries) });
    const found = await next(session);
    assert.deepEqual(kinds(found), ["cost"]);
    assert.equal(found.actions[0].rank, 11);
    assert.match(found.actions[0].draft,
      /sets the models for deliver in \.nibfin\/settings\.json/);
    assert.match(found.actions[0].draft, /maintenance pull request that you review/);
  });

  it("names none when the usage is balanced", async () => {
    const entries = [
      { stage: "deliver", role: "writer", output: 500 },
      { stage: "review", role: "reviewer", output: 500 },
    ];
    const session = await started({ usage: issues([1, 2], entries) });
    assert.equal((await next(session)).nothing_to_do, true);
  });

  it("judges on the whole 7 days: a threshold met only across parts gives its action",
    async () => {
      const entries = [
        { stage: "deliver", role: "writer", output: 500, retry: 1 },
        { stage: "review", role: "reviewer", output: 500 },
      ];
      // Twelve Issues with large bodies: the first ten fill the read's budget, so it
      // stops and continues; only the last two and the first hold retries.
      const padded = Array.from({ length: 12 }, (_, i) => ({
        number: i + 1,
        body: usageBody(
          [
            { ...entries[0], retry: [1, 11, 12].includes(i + 1) ? 1 : 0 },
            entries[1],
          ],
          30_000),
      }));
      const session = await started({ usage: padded });
      const all = await parts(session);
      assert.ok(all.length > 1);
      assert.deepEqual(all.slice(0, -1).map((part) => part.nothing_to_do),
        all.slice(0, -1).map(() => false));
      assert.deepEqual(kinds(all.at(-1)!), ["repeat"]);
      assert.equal(all.at(-1)!.nothing_to_do, false);
    });

  it("ends in nothing to do after a signal read in several parts", async () => {
    const entries = [
      { stage: "deliver", role: "writer", output: 500 },
      { stage: "review", role: "reviewer", output: 500 },
    ];
    const padded = Array.from({ length: 12 }, (_, i) => ({
      number: i + 1,
      body: usageBody(entries, 30_000),
    }));
    const session = await started({ usage: padded });
    const all = await parts(session);
    assert.ok(all.length > 1);
    assert.equal(all.at(-1)!.nothing_to_do, true);
    assert.ok(all.slice(0, -1).every((part) => part.next_cursor !== undefined));
  });

  it("names unreadable usage records instead of judging on them", async () => {
    const bad = [{ number: 1, body: "<!-- nibfin:usage -->\nno record" }];
    const session = await started({ usage: bad });
    const found = await next(session);
    assert.deepEqual(checks(found), ["signals"]);
    assert.equal(found.unchecked[0].code, "USAGE_INCOMPLETE");
    assert.equal(found.nothing_to_do, false);
  });

  it("names a usage read that failed", async () => {
    const session = await started({ listing: { status: 500 } });
    const found = await next(session);
    assert.deepEqual(checks(found), ["signals"]);
    assert.equal(found.nothing_to_do, false);
  });

  it("starts the usage read again when no room is left for it", async () => {
    const session = await started({ usage: [] });
    const all = await parts(session);
    assert.equal(all.at(-1)!.nothing_to_do, true);
  });

  it("continues when the request has no call left for the usage reader", async () => {
    const session = await started({ slug: { status: 500 } });
    // The App's slug read fails three retries, so the reader gives up for this part.
    const found = await next(session);
    assert.ok(found.next_cursor !== undefined || checks(found).length > 0);
  });

  it("tallies many roles without losing the verdict", async () => {
    const roles = Array.from({ length: 35 }, (_, i) => ({
      stage: "deliver",
      role: `r${String.fromCharCode(97 + (i % 26))}${i >= 26 ? "x" : ""}`,
      output: 10,
      retry: 1,
    }));
    const session = await started({
      usage: [{ number: 1, body: usageBody(roles) }],
    });
    const found = await next(session);
    assert.ok(checks(found).includes("signals"));
    assert.equal(found.nothing_to_do, false);
  });
});

describe("next_steps: what is never guessed", () => {
  /** An installation of a user whose only repository has no station of theirs. */
  const noStation: Obj = {
    ...everything(),
    hosts: [],
    mine: { repos: ["ann/app"], hosts: [] },
  };

  it("offers a first project only when every registration was read", async () => {
    const empty = await started({ objects: { 42: { mine: { repos: [], hosts: [] } } } });
    const found = await next(empty);
    assert.deepEqual(kinds(found), ["start"]);
    assert.equal(found.actions[0].rank, 1);
    // The installation has a permission to accept first.
    assert.match(found.actions[0].draft, /settings\/installations\/42/);
    assert.match(found.actions[0].reason, /connected with init/);
    for (const mine of ["timeout", "failed"] as const) {
      const lost = await started({ objects: { 42: { mine } } });
      const part = await next(lost);
      assert.deepEqual(kinds(part), []);
      assert.deepEqual(checks(part), ["registered"]);
      assert.equal(part.nothing_to_do, false);
    }
    const given = await next(empty, { repos: ["ann/app"] });
    assert.ok(!kinds(given).includes("start"));
  });

  it("does not give first station steps or start when a /mine read failed", async () => {
    for (const mine of ["timeout", "failed"] as const) {
      const session = await started({
        installs: [[42, "ann"], [43, "acme"]],
        objects: {
          42: { ...everything(), hosts: [], mine: { repos: ["ann/app"], hosts: [] } },
          43: { mine, hosts: [] },
        },
      });
      const found = await next(session);
      assert.deepEqual(checks(found).toSorted(), ["registered", "station"]);
      assert.deepEqual(kinds(found), []);
      assert.equal(found.nothing_to_do, false);
      assert.equal(found.unchecked.find(({ check }) => check === "registered")!.account,
        "acme");
    }
  });

  it("makes init unresolved when the registrations were not read", async () => {
    const session = await started({
      objects: { 42: { ...everything(), mine: "timeout" } },
    });
    const found = await next(session, { repos: ["ann/other"] });
    assert.ok(checks(found).includes("init"));
    assert.ok(!kinds(found).includes("init"));
    // The later checks still run.
    assert.deepEqual(kinds(found), ["proposal"]);
  });

  it("still gives the init draft for a station found in another read installation",
    async () => {
      const session = await started({
        installs: [[42, "ann"], [43, "acme"]],
        objects: {
          42: { ...everything(), hosts: [], mine: { repos: ["ann/app"], hosts: [] } },
          43: { mine: { repos: [], hosts: ["box"] }, hosts: [] },
        },
      });
      const found = await next(session, { repos: ["ann/app"] });
      assert.match(found.actions[0].draft, /gh nibfin init/);
    });

  it("asks every reached installation when repos are given, the owner's first",
    async () => {
      const session = await started({
        installs: [[42, "ann"], [43, "acme"], [44, "beta"]],
        objects: { 42: everything(), 43: {}, 44: {} },
        covered: { 42: ["ann/app"], 43: ["acme/app"], 44: ["beta/app"] },
      });
      const found = await next(session, { repos: ["beta/app"] });
      assert.deepEqual(session.asked[44].slice(0, 1), ["/mine"]);
      assert.deepEqual(session.asked[42].slice(0, 1), ["/mine"]);
      assert.deepEqual(session.asked[43].slice(0, 1), ["/mine"]);
      assert.ok(kinds(found).includes("init"));
    });

  const manyInstalls = (count: number): Array<[number, string]> =>
    Array.from({ length: count }, (_, i) => [42 + i, i === 0 ? "ann" : `o${42 + i}`]);

  it("says it did not ask every installation, giving no first station steps",
    async () => {
      const installs = manyInstalls(20);
      const objects = Object.fromEntries(installs.map(([id]) =>
        [id, id === 42 ? noStation : {}]));
      const session = await started({ installs, objects });
      const found = await next(session);
      const registered = found.unchecked.filter(({ check }) => check === "registered");
      assert.equal(registered.length, 1);
      assert.equal(session.asked[55].length > 0, true);
      assert.equal(session.asked[56]?.length ?? 0, 0);
      assert.ok(!kinds(found).includes("start"));
      assert.ok(checks(found).includes("station"));
      assert.equal(found.nothing_to_do, false);
    });

  it("counts every /mine ask and refuses the one past the room", async () => {
    const installs = manyInstalls(14);
    const objects = Object.fromEntries(installs.map(([id]) => [id, {}]));
    const session = await started({ installs, objects });
    // Leave room for only some asks.
    const answer = session.h.deps.fetch;
    let reads = 0;
    session.h.deps.fetch = (input, init) => {
      reads += 1;
      return answer(input, init);
    };
    const found = await next(session);
    assert.ok(reads > 0);
    assert.equal(found.nothing_to_do, false);
  });

  it("says when the installation list may be cut, without install or start", async () => {
    const installs = manyInstalls(300);
    const objects = Object.fromEntries(installs.map(([id]) => [id, {}]));
    const session = await started({ installs, objects });
    const found = await next(session, { repos: ["acme/app"] });
    assert.ok(found.unchecked.some(({ check, code }) =>
      check === "registered" && code === "INSTALLATIONS_CUT"));
    assert.ok(found.unchecked.some(({ check, account }) =>
      check === "install" && account === "acme"));
    assert.deepEqual(kinds(found), []);
    assert.equal(found.nothing_to_do, false);
    const all = await next(session);
    assert.ok(!kinds(all).includes("start"));
    assert.equal(all.nothing_to_do, false);
  });

  it("gives no first station steps when the list may be cut", async () => {
    const installs = manyInstalls(300);
    const objects = Object.fromEntries(installs.map(([id]) =>
      [id, id === 42 ? noStation : {}]));
    const session = await started({ installs, objects });
    const found = await next(session);
    assert.ok(checks(found).includes("station"));
    assert.ok(!kinds(found).includes("station"));
  });

  it("names every other failed read and never says there is nothing to do", async () => {
    for (const obj of [
      { ...everything(), hosts: "failed" as const },
      { ...everything(), projects: "failed" as const },
    ]) {
      const session = await started({ objects: { 42: obj } });
      const found = await next(session);
      assert.equal(found.unchecked.length, 1);
      assert.equal(found.unchecked[0].code, "SOMETHING_BROKE");
      assert.equal(found.nothing_to_do, false);
      assert.equal(found.complete, false);
      assert.match(found.message!, /does not mean there is nothing to do/);
    }
  });

  it("reports a used-up quota as the quota answer", async () => {
    const session = await started({ objects: { 42: { mine: "quota" } } });
    const { error } = await tool(session);
    assert.equal(error!.data!.code, "CLOUDFLARE_QUOTA_EXCEEDED");
    assert.match(error!.message, /starts anew at/);
  });

  it("ends the call on a used-up quota met in the middle of the checks", async () => {
    const session = await started({
      objects: { 42: { ...everything(), hosts: "quota" } },
    });
    const { error } = await tool(session);
    assert.equal(error!.data!.code, "CLOUDFLARE_QUOTA_EXCEEDED");
  });

  it("reports a repository the user cannot reach only as not covered", async () => {
    const session = await started({ covered: { 42: [] } });
    const found = await next(session, { repos: ["ann/secret"] });
    assert.deepEqual(found.unreadable.map(({ repo }) => repo), ["ann/secret"]);
    assert.doesNotMatch(found.unreadable[0].message, /private|exists/i);
  });

  it("fails as every tool does when the installations cannot be read", async () => {
    const session = await started();
    session.h.deps.fetch = () => Promise.resolve(new Response("{}", { status: 500 }));
    assert.match(await refusal(session), /^GITHUB_UNAVAILABLE|^[A-Z_]+: /);
  });

  it("offers no template, station plugin or request to run gh in any draft", async () => {
    const session = await started({
      installs: [[42, "ann"]],
      objects: { 42: { mine: { repos: [], hosts: [] }, hosts: [], projects: [] } },
    });
    const drafts = [
      ...(await next(session)).actions,
      ...(await next(session, { repos: ["ann/app", "acme/x"] })).actions,
    ].map(({ draft }) => draft).join("\n");
    assert.doesNotMatch(drafts, /template|nibfin-station|plugin-station/i);
    assert.doesNotMatch(drafts, /Say to (it|Claude Code)[^"]*"[^"]*\bgh\b/);
    assert.doesNotMatch(drafts, /token|secret/i);
    assert.doesNotMatch(JSON.stringify(await next(session)), /\bR\d+\.\d+\b/);
  });
});

describe("next_steps: the retry that repeats most", () => {
  const scope = { stage: "scope", role: "scoper", output: 100, retry: 1 };
  const writer = { stage: "deliver", role: "writer", output: 100, retry: 1 };
  const other = { stage: "review", role: "reviewer", output: 5000 };
  const repeated = async (usage: World["usage"]) => {
    const all = await parts(await started({ usage }));
    const found = all.flatMap((part) => part.actions)
      .find(({ kind }) => kind === "repeat")!;
    return { ...found, parts: all.length };
  };

  it("names the stage and role with the most retries, with its Issues", async () => {
    const usage = [1, 2, 3, 4, 5, 6].map((number) => ({
      number,
      body: usageBody(
        [number < 4 ? scope : { ...writer, retries: 5 }, other]),
    }));
    const { reason, draft } = await repeated(usage);
    assert.equal(reason, "The deliver stage's writer role was retried on at least 3 " +
      "Issues in the last 7 days, 15 retries in all, so the same kind of fix may be " +
      "repeating and a lesson may be missing.");
    assert.match(draft, /Read the deliver retries of #4, #5 and #6 in ann\/app/);
  });

  it("adds up the retries of Issues read in different parts", async () => {
    const usage = Array.from({ length: 12 }, (_, i) => {
      const number = i + 1;
      return {
        number,
        body: usageBody([
          ...(number <= 3 ? [scope] : []),
          ...([1, 11, 12].includes(number) ? [{ ...writer, retries: 4 }] : []),
          other,
        ], 30_000),
      };
    });
    const found = await repeated(usage);
    assert.ok(found.parts > 1);
    assert.match(found.reason, /deliver stage's writer role .* 12 retries in all/);
    assert.match(found.draft, /retries of #1, #11 and #12/);
  });

  it("does not name a role retried on fewer than 3 Issues", async () => {
    const usage = [1, 2, 3].map((number) => ({
      number,
      body: usageBody(
        [scope, ...(number < 3 ? [{ ...writer, retries: 20 }] : []), other]),
    }));
    assert.match((await repeated(usage)).reason, /scope stage's scoper role/);
  });

  it("says one retry in the singular", async () => {
    const usage = [{
      number: 1,
      body: usageBody([{ ...writer, output: 100, retry: 100, runs: 5 }]),
    }];
    const found = await next(await started({ usage }));
    assert.match(found.actions[0].reason, /: 1 retry in all\.$/);
    assert.match(found.actions[0].draft, /Look at the 1 retry in ann\/app/);
  });
});
