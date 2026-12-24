// What `next_steps` does with a repository GitHub does not find: it ranks below every
// Issue that waits for the user and above the usage signals.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import "./fake-cloudflare.test.ts";
import {
  histories,
  host,
  kinds,
  next,
  node,
  nowNamed,
  type Obj,
  parts,
  pendingBody,
  record,
  said,
  search,
  started,
  type World,
} from "./fake-next.test.ts";

let logMock: ReturnType<typeof mock.method>;
beforeEach(() => {
  logMock = mock.method(console, "log", () => {});
});
afterEach(() => logMock.mock.restore());

/** `repo`'s Issue 1 is stopped and waits for the user. */
const waiting = async (repo: string): Promise<World> => ({
  search: search([node(repo, 1)]),
  history: histories(
    [said(1, pendingBody), said(2, await record("needs-person", "person"))]),
});

/** A usage listing that fails, so a usage read that is made shows in `unchecked`. */
const noUsage: World = { listing: { status: 500 } };

describe("next_steps: a repository GitHub does not find", () => {
  it("comes after an Issue that waits for the user, in either order", async () => {
    for (const repos of [["ann/gone", "ann/app"], ["ann/app", "ann/gone"]]) {
      const session = await started(await waiting("ann/app"));
      const found = await next(session, { repos });
      assert.deepEqual(kinds(found), ["pending", "missing"]);
      assert.deepEqual(found.actions.map(({ rank }) => rank), [6, 8]);
      const [, action] = found.actions;
      assert.equal(action.repo, "ann/gone");
      assert.equal(action.reason, "GitHub does not find ann/gone for you: it was " +
        "deleted, or it is private and either outside the Nibfin App's installation " +
        "on ann or not open to you.");
      assert.equal(action.draft, "Only you can take this step (add ann/gone to the " +
        "installation, only if it still exists and should be covered): open " +
        "https://github.com/settings/installations/42.");
      assert.deepEqual(found.unreadable.map(({ repo }) => repo), ["ann/gone"]);
      assert.equal(found.nothing_to_do, false);
    }
  });

  it("ranks below the waiting Issue also when another part finds it", async () => {
    const installs = Array.from({ length: 6 }, (_, i): [number, string] =>
      i === 0 ? [42, "ann"] : [42 + i, `o${42 + i}`]);
    const obj = (login: string): Obj => ({
      mine: { repos: [`${login}/app`], hosts: ["box"] },
      hosts: [host()],
      projects: [{ repos: [{ name: `${login}/app` }], latest: 1 }],
    });
    const names = installs.map(([, login]) => `${login}/app`);
    const last = names.at(-1)!;
    for (const repos of [["ann/gone", ...names], [...names.toReversed(), "ann/gone"]]) {
      const session = await started({
        ...await waiting(last),
        installs,
        objects: Object.fromEntries(installs.map(([id, login]) => [id, obj(login)])),
        covered: Object.fromEntries(installs.map(([id, login]) =>
          [id, [`${login}/app`]])),
      });
      const all = await parts(session, { repos });
      const at = (kind: string) =>
        all.findIndex((part) => kinds(part).includes(kind));
      assert.notEqual(at("pending"), at("missing"));
      const merged = all.flatMap((part) => part.actions)
        .toSorted((a, b) => a.rank - b.rank);
      assert.deepEqual(merged.map(({ kind }) => kind), ["pending", "missing"]);
    }
  });

  it("leaves a shown repository the App does not cover as it was", async () => {
    const session = await started({
      covered: { 42: [] },
      reads: { "ann/app": nowNamed("ann/app") },
    });
    const [action] = (await next(session, { repos: ["ann/app"] })).actions;
    assert.equal(action.kind, "cover");
    assert.equal(action.rank, 2);
    assert.equal(action.reason, "ann/app is not covered by the Nibfin App's " +
      "installation on ann, or you have no access to it.");
    assert.match(action.draft, /add ann\/app to the installation if it should be/);
  });

  it("never hides a waiting Issue behind three of them, but stops the usage read",
    async () => {
      const session = await started({ ...await waiting("ann/app"), ...noUsage });
      const found = await next(session,
        { repos: ["ann/a", "ann/b", "ann/c", "ann/app"] });
      assert.deepEqual(kinds(found), ["pending", "missing", "missing"]);
      assert.deepEqual(found.unchecked, []);
    });

  it("reads nothing more once three more important actions are kept", async () => {
    // The repository GitHub does not find comes first, so it is collected but then
    // pushed out by three accounts without the App.
    const session = await started(noUsage);
    const found = await next(session,
      { repos: ["ann/gone", "acme/a", "beta/a", "gamma/a", "ann/app"] });
    assert.deepEqual(kinds(found), ["install", "install", "install"]);
    assert.deepEqual(found.unchecked, []);
    assert.equal(found.complete, true);
    assert.deepEqual(session.asked[42], ["/mine"]);
    assert.equal(session.made.filter((call) => call === "graphql").length, 0);
  });
});
