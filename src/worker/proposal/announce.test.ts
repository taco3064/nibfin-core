// The announcement of a new Proposal version to the project's repositories.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import {
  appConfig,
  type FetchCall,
  installationId,
  type Reply,
} from "../fake-worker.test.ts";
import { announceCap, announcement, maxPayloadBytes } from "./announce.ts";
import {
  announceRoutes,
  app,
  fakeProjects,
  lib,
  repoList,
  web,
} from "./fake-project.test.ts";
import {
  applyEdits,
  attachRepo,
  createProject,
  importMarkdown,
  type ProposalContext,
  readProposal,
} from "./index.ts";
import type { Project, Version } from "./store.ts";

let lines: Record<string, string | number>[];
let logMock: ReturnType<typeof mock.method>;
beforeEach(() => {
  lines = [];
  logMock = mock.method(console, "log", (line: string) => {
    lines.push(JSON.parse(line) as Record<string, string | number>);
  });
});
afterEach(() => {
  logMock.mock.restore();
});

const mintPath = `POST /app/installations/${installationId}/access_tokens`;
const listPath = `GET /user/installations/${installationId}/repositories`;
const refused: Reply = { status: 422, body: {} };
const down: Reply = { status: 500, body: {} };

const edit = [
  { kind: "addSection" as const, number: 1, title: "Goals" },
  { kind: "addRule" as const, section: 0, text: "One." },
];

type Fake = ReturnType<typeof fakeProjects>;
type Context = ProposalContext & { deps: { calls: FetchCall[] } };

/** A project of `app` and `lib` that has no version yet. */
async function project() {
  const fake = fakeProjects();
  const { id } = await createProject(fake.owner, "Plan", app.name);
  await attachRepo(fake.owner, id, lib.name);
  return { ...fake, id };
}

/** A caller whose GitHub answers `routes` besides the usual ones. */
function caller(fake: Fake, routes: Record<string, Reply | Reply[]> = {}) {
  const granted = [[app, "admin"], [lib, "admin"]] as const;
  return fake.as("ann", granted, routes as Record<string, Reply>) as Context;
}

const dispatches = (context: Context) =>
  context.deps.calls.filter(({ url }) => url.endsWith("/dispatches"));
const mints = (context: Context) =>
  context.deps.calls.filter(({ url }) => url.endsWith("/access_tokens"));
const failures = () => lines
  .filter(({ code }) => code === "PROPOSAL_ANNOUNCE_FAILED")
  .map(({ repo, reason }) => [repo, reason]);
const sent = () => lines
  .filter(({ code }) => code === "PROPOSAL_ANNOUNCED")
  .map((line) => line.sent);

describe("the announcement of a version", () => {
  it("sends each repository one event after an edit and after an import", async () => {
    const fake = await project();
    const context = caller(fake, {
      "GET /installation/repositories": announceRoutes([
        { id: app.id, name: "acme/renamed" }, lib,
      ])["GET /installation/repositories"],
      "POST /repos/acme/renamed/dispatches": { status: 204 },
    });
    await applyEdits(context, fake.id, 0, edit);
    await Promise.all(fake.pending);
    assert.deepEqual(mints(context).map(({ body }) => body),
      [{ repository_ids: [1, 2], permissions: { contents: "write" } }]);
    const body = {
      event_type: "nibfin-proposal-updated",
      client_payload: {
        project: { id: fake.id, name: "Plan" },
        version: 1,
        previous: 0,
        added: ["R1.1"],
        changed: [],
        deleted: [],
        text: true,
        truncated: false,
      },
    };
    assert.deepEqual(dispatches(context).map((call) => [call.url, call.auth, call.body]),
      [
        ["/repos/acme/renamed/dispatches", "Bearer ghs_project", body],
        ["/repos/acme/lib/dispatches", "Bearer ghs_project", body],
      ]);
    assert.deepEqual(sent(), [2]);
    // Every request of the invocation is counted, the access checks included.
    assert.equal(context.requests.used, context.deps.calls.length);

    context.deps.calls.length = 0;
    await importMarkdown(context, fake.id, 1, "## 1. Goals\n\n- R1.1 First.\n");
    await Promise.all(fake.pending);
    assert.deepEqual(dispatches(context).map(({ url }) => url),
      ["/repos/acme/renamed/dispatches", "/repos/acme/lib/dispatches"]);
  });

  it("sends nothing for a refused or conflicting write", async () => {
    const fake = await project();
    const context = caller(fake);
    await assert.rejects(applyEdits(context, fake.id, 1, edit));
    await assert.rejects(importMarkdown(context, fake.id, 5, "## 1. A\n"));
    assert.equal(fake.pending.length, 0);
    assert.equal(mints(context).length, 0);
  });

  it("answers before the event is sent", async () => {
    const fake = await project();
    const context = caller(fake);
    const version = await applyEdits(context, fake.id, 0, edit);
    assert.equal(version.n, 1);
    assert.equal(dispatches(context).length, 0);
    await Promise.all(fake.pending);
    assert.equal(dispatches(context).length, 2);
  });

  it("retries a failing event and still sends the others", async () => {
    const fake = await project();
    const context = caller(fake, { "POST /repos/acme/app/dispatches": down });
    await applyEdits(context, fake.id, 0, edit);
    await Promise.all(fake.pending);
    assert.equal(dispatches(context).length, 5);
    assert.deepEqual(failures(), [[app.id, 500]]);
    assert.deepEqual(sent(), [1]);
  });

  it("logs a repository the token does not list", async () => {
    const fake = await project();
    const listing = announceRoutes([app])["GET /installation/repositories"];
    const context = caller(fake, { "GET /installation/repositories": listing });
    await applyEdits(context, fake.id, 0, edit);
    await Promise.all(fake.pending);
    assert.deepEqual(failures(), [[lib.id, "not_listed"]]);
    assert.deepEqual(sent(), [1]);
  });

  it("logs all when the token is refused and keeps the version", async () => {
    const fake = await project();
    const context = caller(fake, { [mintPath]: refused });
    await applyEdits(context, fake.id, 0, edit);
    await Promise.all(fake.pending);
    assert.equal(mints(context).length, 4);
    assert.equal(dispatches(context).length, 0);
    assert.deepEqual(failures(), [["all", 422]]);
    assert.equal((await readProposal(context, fake.id)).version, 1);
  });

  it("logs the code when the App key cannot be used", async () => {
    const fake = await project();
    const context = caller(fake);
    context.config = { ...appConfig, privateKey: "no key" };
    await applyEdits(context, fake.id, 0, edit);
    await Promise.all(fake.pending);
    assert.deepEqual(failures(), [["all", "APP_KEY_INVALID"]]);
  });

  it("asks for no second token once the installation is removed", async () => {
    const fake = await project();
    const context = caller(fake, { [mintPath]: refused });
    await applyEdits(context, fake.id, 0, edit);
    await fake.installation.storage.delete(`project:${fake.id}`);
    await Promise.all(fake.pending);
    assert.equal(mints(context).length, 4);
    assert.deepEqual(failures(), [["all", 422]]);
  });

  it("logs a failure that is no answer of GitHub", async () => {
    const fake = await project();
    const context = caller(fake);
    await applyEdits(context, fake.id, 0, edit);
    await Promise.all(fake.pending);
    // The time of the version is read once; signing the JWT reads it again.
    let reads = 0;
    context.deps.now = () => {
      reads += 1;
      if (reads > 1) {
        throw new Error("clock");
      }
      return 0;
    };
    await applyEdits(context, fake.id, 1, [
      { kind: "addRule", section: 0, text: "Two." },
    ], [{ rules: ["R1.2"], repos: [app.name, lib.name], change: false, reason: "No." }]);
    await Promise.all(fake.pending);
    assert.deepEqual(failures(), [["all", "WORKER_FAILED"]]);
  });

  it("logs a failure to read the project again", async () => {
    const fake = await project();
    const context = caller(fake, { [mintPath]: refused });
    await applyEdits(context, fake.id, 0, edit);
    mock.method(fake.installation.storage, "get", () =>
      Promise.reject(new RangeError("storage")));
    await Promise.all(fake.pending);
    mock.restoreAll();
    assert.ok(failures().some(([, reason]) => reason === "RangeError"));
  });

  /** Writes a version whose first mint is refused while the project becomes `repos`. */
  async function changedDuringMint(repos: Project["repos"]) {
    const fake = await project();
    const context = caller(fake, {
      [mintPath]: [
        refused,
        refused,
        refused,
        refused,
        announceRoutes()[mintPath],
      ],
      "GET /installation/repositories":
        announceRoutes([app])["GET /installation/repositories"],
    });
    const wait = context.deps.wait;
    context.deps.wait = async (seconds) => {
      // GitHub's webhook arrives while the mint is retried.
      await fake.installation.storage.put(`project:${fake.id}`, {
        ...(await fake.installation.storage.get<Project>(`project:${fake.id}`))!,
        repos,
      });
      await wait(seconds);
    };
    await applyEdits(context, fake.id, 0, edit);
    await Promise.all(fake.pending);
    const ids = mints(context).map(({ body }) =>
      (body as { repository_ids: number[] }).repository_ids);
    return { context, ids };
  }

  for (const [title, attached] of [
    ["asks once more for the repositories a removal left", []],
    ["leaves out a repository that was attached in place of the removed one", [web]],
  ] as const) {
    it(title, async () => {
      const { context, ids } = await changedDuringMint([app, ...attached]);
      assert.deepEqual(ids.slice(3), [[1, 2], [1]]);
      assert.deepEqual(dispatches(context).map(({ url }) => url),
        ["/repos/acme/app/dispatches"]);
      assert.deepEqual(sent(), [1]);
      assert.deepEqual(failures(), []);
    });
  }

  it("starts no attempt above the cap and logs what it did not reach", async () => {
    const fake = await project();
    // Two retries during the announcement take the count past the cap.
    const context = caller(fake, { "POST /repos/acme/app/dispatches": down });
    await applyEdits(context, fake.id, 0, edit);
    context.requests.used = announceCap - 3;
    await Promise.all(fake.pending);
    assert.equal(context.requests.used, announceCap + 1);
    assert.equal(dispatches(context).length, 2);
    assert.deepEqual(failures(), [[app.id, "budget"], [lib.id, "budget"]]);
    assert.deepEqual(sent(), [0]);
  });

  it("sends nothing when the caller left no room", async () => {
    const fake = await project();
    const context = caller(fake);
    context.requests.used = announceCap + 1;
    await applyEdits(context, fake.id, 0, edit);
    await Promise.all(fake.pending);
    assert.equal(mints(context).length, 0);
    assert.deepEqual(failures(), [["all", "budget"]]);
  });

  it("stays within 50 requests after access checks that used every retry", async () => {
    const fake = await project();
    // Three pages of each list, every page after three failures: 28 requests.
    const slow = (...replies: Reply[]): Reply[] =>
      replies.flatMap((reply) => [down, down, down, reply]);
    const page = (ids: number[]): Reply =>
      ({ status: 200, body: { installations: ids.map((id) => ({ id })) } });
    const others = Array.from({ length: 100 }, (_, index) => 1000 + index);
    const unrelated = repoList(
      others.map((id) => [{ id, name: `acme/${id}` }, "admin"] as const), 300);
    const repos = repoList([[app, "admin"], [lib, "admin"]], 300);
    const context = caller(fake, {
      "GET /user": slow({ status: 200, body: { id: 3, login: "ann" } }),
      "GET /user/installations":
        slow(page(others), page(others), page([installationId])),
      [listPath]: slow(unrelated, unrelated, repos),
    });
    context.requests.used = 22;
    await applyEdits(context, fake.id, 0, edit);
    await Promise.all(fake.pending);
    assert.equal(context.deps.calls.length, 28);
    assert.equal(context.requests.used, 50);
    assert.deepEqual(failures(), [["all", "budget"]]);
  });
});

describe("the payload", () => {
  const plan: Project = {
    id: "p",
    name: "x".repeat(100),
    repos: [{ id: web.id, name: web.name }],
    createdBy: "ann",
    at: 0,
    latest: 7,
  };
  const ids = (section: number, length: number) =>
    Array.from({ length }, (_, rule) => `R${section}.${rule + 1}`);
  const version = (added: string[], changed: string[], deleted: string[]): Version =>
    ({ n: 7, by: { id: 3, login: "ann" }, at: 0, added, changed, deleted, text: false });
  const size = (payload: object) => Buffer.byteLength(JSON.stringify(payload));

  it("cuts the deleted, then the changed, then the added ids to fit", () => {
    const all = version(ids(1, 4000), ids(2, 4000), ids(3, 4000));
    const cut = announcement(plan, all);
    assert.ok(size(cut) <= maxPayloadBytes);
    assert.ok(size(cut) > maxPayloadBytes - 20);
    assert.equal(cut.truncated, true);
    assert.equal(cut.added.length, 4000);
    assert.ok(cut.changed.length > 0 && cut.changed.length < 4000);
    assert.deepEqual(cut.deleted, []);
    assert.equal(all.deleted.length, 4000);
    const most = announcement(plan, version(ids(1, 9000), ids(2, 1), ids(3, 1)));
    assert.deepEqual([most.changed, most.deleted], [[], []]);
    assert.ok(most.added.length < 9000 && size(most) <= maxPayloadBytes);
  });
});
