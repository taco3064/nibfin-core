// The Worker's `init` routes, driven through the installation object's routes over a
// fake GitHub: the cases of `gh nibfin init` that run in the Worker, the plan's hash and
// the subrequest limit.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import "./fake-cloudflare.test.ts";
import {
  cleanup,
  FakeGitHub,
  installationObject,
  workflow,
} from "./fake-init.test.ts";
import { FakeResponsePair, FakeState, ownerId } from "./fake-worker.test.ts";
import { countedKey, recordKey } from "./keys.ts";
import { counted, OutOfRoom } from "./subrequests.ts";

const { NibfinQueue } = await import("./object.ts");

let logMock: ReturnType<typeof mock.method>;
beforeEach(() => {
  logMock = mock.method(console, "log", () => {});
});
afterEach(() => logMock.mock.restore());

const labelNames = ["request", "scope", "shaped", "delivered", "pause", "pending"];
const ids = (steps: Array<{ id: string }> = []) => steps.map((step) => step.id);
const changing = (steps: Array<{ id: string; noChange?: boolean }> = []) =>
  ids(steps.filter((step) => !step.noChange));
const settingIds = [
  "setting:pull_request_creation_policy",
  "setting:delete_branch_on_merge",
  "setting:merge_method",
];
const ruleIds = [
  "pull-request", "stale-approvals", "conversations", "status-checks", "force-push",
  "deletion",
].map((name) => `ruleset:${name}`);
const manualNote = "set in the web UI https://github.com/acme/app/settings: Issues → " +
  "Creation allowed by: Collaborators only (GitHub has no API for it)";
const cleanupIds = [
  `file:${workflow("issue")}`, `file:${workflow("job")}`, `branch:${cleanup}`, "pr",
];
const readsSetting = (github: FakeGitHub) =>
  github.calls.includes("POST /app/installations/42/access_tokens");

describe("init of a repository", () => {
  it("plans, applies and reads back a first run, and changes nothing again", async () => {
    const w = installationObject();
    const { plan, apply } = await w.run();
    assert.equal(plan.status, 200);
    assert.equal(plan.body.state, "planned");
    assert.equal(plan.body.stations, 0);
    const labels = labelNames.map((name) => `label:${name}`);
    assert.deepEqual(ids(plan.body.steps),
      ["register", ...labels, ...settingIds, "up-to-date", ...ruleIds, "old-workflows"]);
    assert.deepEqual(plan.body.notes, [manualNote]);
    assert.equal(apply.body.state, "applied");
    assert.equal(apply.body.used, apply.count);
    assert.deepEqual(ids(apply.body.steps), ["register", ...labels]);
    assert.ok(apply.body.steps!.every((step) => step.done));
    assert.deepEqual(w.github.labels, labelNames);
    // No file is written.
    assert.ok(w.github.writes().every((call) =>
      call.endsWith("/labels") || call === "PATCH /repos/acme/app"));

    const read = await w.init("readback");
    assert.equal(read.body.state, "confirmed");
    assert.equal(read.body.registered, true);
    assert.deepEqual(read.body.labels, labelNames);
    assert.ok(read.body.steps!.every((step) => step.confirmed));
    assert.equal(read.body.install, undefined);
    assert.equal(read.body.cleanupPr, undefined);

    w.github.calls = [];
    const again = await w.run();
    assert.deepEqual(changing(again.plan.body.steps), []);
    assert.deepEqual(again.apply.body.steps, []);
    assert.deepEqual(w.github.writes(), ["PATCH /repos/acme/app"]);
  });

  it("starts the offline limit read of a new registration only with room", async () => {
    const roomy = installationObject();
    roomy.github.admin = false;
    const { apply } = await roomy.run();
    assert.ok(readsSetting(roomy.github));
    assert.ok(apply.count >= 24);

    const tight = installationObject();
    tight.github.admin = false;
    const plan = await tight.init("plan");
    const full = await tight.init("apply", { hash: plan.body.hash, used: "30" });
    assert.equal(full.body.state, "applied");
    assert.ok(full.count < 50);
    assert.equal(readsSetting(tight.github), false);
  });

  it("renames labels of another case and keeps the others", async () => {
    const w = installationObject();
    const many = Array.from({ length: 100 }, (_, index) => `x${index}`);
    w.github.labels = [...many, "Scope", "pause", "shaped", "REQUEST"];
    const { plan, apply } = await w.run();
    assert.deepEqual(changing(plan.body.steps), [
      "register", "label:request", "label:scope", "label:delivered", "label:pending",
    ]);
    const renamed = plan.body.steps!.find((step) => step.id === "label:scope")!;
    assert.deepEqual([renamed.action, renamed.current], ["rename label", "named Scope"]);
    assert.equal(apply.body.state, "applied");
    const read = await w.init("readback");
    assert.deepEqual(read.body.labels, labelNames);
  });

  it("counts a label that someone else created meanwhile as done", async () => {
    const w = installationObject();
    w.github.fail["POST /repos/acme/app/labels"] = { status: 422, applied: true };
    const { apply } = await w.run();
    assert.equal(apply.body.state, "applied");
    assert.deepEqual(w.github.labels, labelNames);
    // Read again before it would be sent again.
    assert.equal(w.github.writes().length, 7);
  });

  it("reads back a label that is not there as not applied", async () => {
    const w = installationObject();
    await w.run();
    w.github.labels = ["Request"];
    const read = await w.init("readback");
    assert.deepEqual([read.status, read.body.code], [409, "NOT_APPLIED"]);
    assert.match(read.body.message!, /label request is named Request/);
    assert.match(read.body.message!, /label scope is absent/);
    assert.equal(read.body.registered, true);
  });

  it("reads back a missing registration as not applied", async () => {
    const w = installationObject();
    const read = await w.init("readback");
    assert.equal(read.body.code, "NOT_APPLIED");
    assert.match(read.body.message!, /not registered with the Nibfin Worker/);
  });

  it("registers a user who is not an admin and changes nothing else", async () => {
    const w = installationObject();
    w.github.admin = false;
    const { plan, apply } = await w.run();
    assert.deepEqual(ids(plan.body.steps), ["register"]);
    assert.match(plan.body.notes![0], /init changes no repository setting/);
    assert.equal(apply.body.state, "applied");
    assert.deepEqual(w.github.writes(), []);
    const read = /labels|contents\/\.github|pulls/;
    assert.deepEqual(w.github.calls.filter((call) => read.test(call)), []);
    const back = await w.init("readback");
    assert.equal(back.body.registered, true);
    assert.equal(back.body.labels, undefined);
  });

  it("gives an admin of another account's repository the install link", async () => {
    const w = installationObject();
    w.github.login = "collab";
    await w.run();
    const read = await w.init("readback");
    const url = "https://github.com/apps/nibfin-acme/installations/new";
    assert.deepEqual(read.body.install, { url });
    const expected = "the Nibfin App reaches only the repositories its installation " +
      `covers; choose them for acme/app at ${url}`;
    assert.ok(read.body.notes!.some((note) => note === expected));
  });

  it("stops before any write where the App does not cover it", async () => {
    for (const [admin, installed] of [[true, undefined], [false, 7]] as const) {
      const w = installationObject();
      w.github.admin = admin;
      w.github.installed = installed;
      const plan = await w.init("plan");
      assert.deepEqual([plan.status, plan.body.code], [409, "APP_NOT_INSTALLED"]);
      assert.match(plan.body.install_url!, /nibfin-acme\/installations\/new$/);
      assert.equal(plan.body.message!.includes("ask an admin"), !admin);
      assert.deepEqual(w.github.writes(), []);
    }
  });

  it("passes on another failure of the installation read", async () => {
    const w = installationObject();
    w.github.fail["GET /repos/acme/app/installation"] = { status: 500 };
    assert.equal((await w.init("plan")).body.code, "GITHUB_UNAVAILABLE");
  });

  it("answers the codes of the reads that fail", async () => {
    const cases: Array<[string, number, string]> = [
      ["GET /repos/acme/app", 404, "REPO_UNREADABLE"],
      ["GET /repos/acme/app", 500, "REPO_UNREADABLE"],
      ["GET /repos/acme/app", 401, "USER_TOKEN_INVALID"],
      ["GET /repos/acme/app/labels", 500, "GITHUB_API_FAILED"],
      ["GET /repos/acme/app/contents/.github/workflows", 500, "REPO_UNREADABLE"],
      ["GET /repos/acme/app/pulls", 500, "REPO_UNREADABLE"],
      ["GET /repos/acme/app/git/ref/heads/nibfin-maint/remove-workflows", 500,
        "REPO_UNREADABLE"],
    ];
    for (const [key, status, code] of cases) {
      const w = installationObject(new FakeGitHub().withOldWorkflows());
      w.github.fail[key] = { status };
      assert.equal((await w.init("plan")).body.code, code, key);
      assert.deepEqual(w.github.writes(), []);
    }
    for (const [key, code] of [
      ["GET /repos/acme/app/labels", "GITHUB_API_FAILED"],
      ["GET /repos/acme/app/pulls", "REPO_UNREADABLE"],
    ]) {
      const w = installationObject();
      w.github.fail[key] = { status: 200, body: {} };
      assert.equal((await w.init("plan")).body.code, code, key);
    }
  });

  it("refuses a user who may not write", async () => {
    const w = installationObject();
    w.github.push = false;
    w.github.admin = false;
    assert.equal((await w.init("plan")).body.code, "REPO_WRITE_REQUIRED");
  });

  it("takes the name GitHub answers", async () => {
    const w = installationObject();
    w.github.repo = "Acme/App";
    const plan = await w.init("plan", { repo: "acme/app" });
    assert.equal((plan.body as { repo?: string }).repo, "Acme/App");
  });

  it("answers no other method on its paths", async () => {
    const w = installationObject();
    const url = "https://w.example/installations/42/repos/acme/app/init/plan";
    assert.equal((await w.handle(new Request(url))).status, 404);
  });
});

describe("init with old workflow files", () => {
  const old = () => installationObject(new FakeGitHub().withOldWorkflows());
  const pullsPath = "POST /repos/acme/app/pulls";

  it("deletes them in one PR and keeps both on a rerun", async () => {
    const w = old();
    w.github.pulls = [{ number: 3, head: "nibfin/init" }];
    const { plan, apply } = await w.run();
    assert.deepEqual(changing(plan.body.steps).slice(-4), cleanupIds);
    assert.match(plan.body.notes![1], /earlier init PR #3/);
    assert.equal(apply.body.state, "applied");
    assert.ok(apply.body.steps!.every((step) => step.done));
    const head = w.github.refs.get(cleanup)!;
    assert.deepEqual(w.github.commits.get(head),
      { files: ["README.md"], parents: ["c0"] });
    const read = await w.init("readback");
    assert.equal(read.body.state, "confirmed");
    assert.equal(read.body.cleanupPr, "https://github.com/acme/app/pull/11");

    w.github.calls = [];
    const again = await w.run();
    assert.deepEqual(changing(again.plan.body.steps), []);
    assert.deepEqual(w.github.writes(), ["PATCH /repos/acme/app"]);
  });

  it("needs the installation to have accepted Workflows write", async () => {
    const w = old();
    w.github.workflows = "read";
    const plan = await w.init("plan");
    assert.deepEqual([plan.status, plan.body.code], [403, "SCOPE_MISSING"]);
    assert.match(plan.body.message!, /https:\/\/github\.com\/settings\/x/);
    assert.deepEqual(w.github.writes(), []);
  });

  it("only opens the PR for a branch left without one", async () => {
    const w = old();
    w.github.fail[pullsPath] = { status: 502 };
    const first = await w.run();
    assert.equal(first.apply.body.code, "REPO_WRITE_FAILED");
    w.github.fail = {};
    const head = w.github.refs.get(cleanup);
    const again = await w.run();
    assert.deepEqual(changing(again.plan.body.steps), ["pr"]);
    assert.equal(again.apply.body.state, "applied");
    assert.equal(w.github.refs.get(cleanup), head);
    assert.equal(w.github.pulls.length, 1);
  });

  it("rewrites a leftover branch on an older head", async () => {
    const w = old();
    w.github.fail[pullsPath] = { status: 502 };
    await w.run();
    w.github.fail = {};
    w.github.commits.set("c9", { ...w.github.commits.get("c0")!, parents: ["c0"] });
    w.github.refs.set("main", "c9");
    const { plan, apply } = await w.run();
    const branch = plan.body.steps!.find((step) => step.id === `branch:${cleanup}`)!;
    assert.deepEqual([branch.current, branch.detail],
      ["differs", "replaces earlier contents of that branch"]);
    assert.equal(apply.body.state, "applied");
    const head = w.github.refs.get(cleanup)!;
    assert.deepEqual(w.github.commits.get(head)!.parents, ["c9"]);
    assert.equal(w.github.pulls.length, 1);
  });

  it("creates nothing twice when an answer is lost", async () => {
    for (const path of [pullsPath, "POST /repos/acme/app/git/refs"]) {
      const w = old();
      w.github.fail[path] = { status: 502, applied: true, times: 1 };
      const { apply } = await w.run();
      assert.equal(apply.body.state, "applied", path);
      assert.equal(w.github.calls.filter((call) => call === path).length, 1, path);
      assert.equal(w.github.pulls.length, 1);
    }
    // Also when only the last attempt took effect.
    const w = old();
    w.github.fail[pullsPath] = { status: 502, lastApplied: 4 };
    assert.equal((await w.run()).apply.body.state, "applied");
    assert.equal(w.github.pulls.length, 1);
  });

  it("names the Workflows permission in a refused write", async () => {
    const w = old();
    w.github.fail["POST /repos/acme/app/git/trees"] = { status: 404 };
    const { apply } = await w.run();
    assert.equal(apply.body.code, "REPO_WRITE_FAILED");
    assert.match(apply.body.message!, /Workflows write permission/);
    assert.equal(w.github.refs.has(cleanup), false);
  });

  it("answers the codes of what fails while writing", async () => {
    const cases: Array<[string, { status: number; body?: unknown }, string]> = [
      ["POST /repos/acme/app/git/trees", { status: 401 }, "USER_TOKEN_INVALID"],
      ["POST /repos/acme/app/git/commits", { status: 201 }, "REPO_WRITE_FAILED"],
      ["GET /repos/acme/app/git/ref/heads/main", { status: 404 }, "REPO_UNREADABLE"],
    ];
    for (const [key, failing, code] of cases) {
      const w = old();
      w.github.fail[key] = failing;
      assert.equal((await w.run()).apply.body.code, code, key);
    }
  });

  it("reads back a branch pushed to after the write as not applied", async () => {
    const w = old();
    await w.run();
    w.github.refs.set(cleanup, "c0");
    const read = await w.init("readback");
    assert.equal(read.body.code, "NOT_APPLIED");
    const confirmed = read.body.steps!.filter((step) => step.confirmed);
    assert.ok(!ids(confirmed).includes(`branch:${cleanup}`));
    assert.match(read.body.message!, /is not one commit on main/);
    w.github.pulls = [];
    const none = await w.init("readback");
    assert.match(none.body.message!, /no open PR/);
  });

  it("reads back files that appeared after the plan", async () => {
    const w = installationObject();
    await w.run();
    w.github.withOldWorkflows();
    assert.equal((await w.init("readback")).body.code, "NOT_APPLIED");
  });
});

describe("the plan's hash", () => {
  it("refuses another plan and writes nothing", async () => {
    const w = installationObject();
    const plan = await w.init("plan");
    w.github.withOldWorkflows();
    const apply = await w.init("apply", { hash: plan.body.hash });
    assert.deepEqual([apply.status, apply.body.code], [409, "PLAN_CHANGED"]);
    assert.notEqual(apply.body.plan!.hash, plan.body.hash);
    assert.deepEqual(w.github.writes(), []);
    w.github.admin = false;
    const lost = await w.init("apply", { hash: apply.body.plan!.hash });
    assert.equal(lost.body.code, "PLAN_CHANGED");
  });

  it("stays when steps are finished meanwhile", async () => {
    const w = installationObject();
    const plan = await w.init("plan");
    w.github.labels = ["Request", "scope"];
    const apply = await w.init("apply", { hash: plan.body.hash });
    assert.equal(apply.body.state, "applied");
  });

  it("is required by apply", async () => {
    const w = installationObject();
    for (const hash of [undefined, "abc"]) {
      const apply = await w.init("apply", { hash });
      assert.deepEqual([apply.status, apply.body.code], [400, "BODY_INVALID"]);
    }
    assert.deepEqual(w.github.calls, []);
  });
});

describe("the subrequest limit", () => {
  it("takes no room for a missing or unusable count", async () => {
    for (const used of [null, "many", "999", "50"]) {
      const w = installationObject();
      const plan = await w.init("plan", { used });
      assert.deepEqual([plan.body.state, plan.body.hash, plan.count],
        ["partial", undefined, 50]);
      assert.deepEqual(w.github.calls, []);
    }
  });

  it("answers a plan and a read-back that do not fit with what it read", async () => {
    const w = installationObject();
    for (const step of ["plan", "readback"]) {
      const answer = await w.init(step, { used: "45" });
      assert.deepEqual([answer.body.state, answer.count], ["partial", 50]);
      assert.deepEqual(ids(answer.body.steps), ["register"]);
    }
    const apply = await w.init("apply", { hash: "0".repeat(64), used: "48" });
    assert.deepEqual(apply.body, { state: "partial", steps: [], used: 50 });
  });

  it("stops an apply before the limit and continues with the same hash", async () => {
    const w = installationObject(new FakeGitHub().withOldWorkflows());
    const plan = await w.init("plan");
    const hash = plan.body.hash;
    const first = await w.init("apply", { hash, used: "32" });
    assert.equal(first.body.state, "partial");
    assert.equal(first.count, 50);
    const done = first.body.steps!.filter((step) => step.done);
    assert.ok(done.length > 1 && done.length < first.body.steps!.length);
    const second = await w.init("apply", { hash });
    assert.equal(second.body.state, "applied");
    assert.deepEqual(w.github.labels, labelNames);
    assert.equal(w.github.pulls.length, 1);
  });

  it("leaves a step whose retry does not fit not done", async () => {
    const w = installationObject();
    w.github.admin = true;
    const plan = await w.init("plan");
    w.github.fail["POST /repos/acme/app/labels"] = { status: 500 };
    const apply = await w.init("apply", { hash: plan.body.hash, used: "37" });
    assert.equal(apply.body.state, "partial");
    assert.ok(apply.count <= 50);
    assert.equal(apply.body.steps![1].done, false);
  });

  it("counts every attempt and a followed redirect", async () => {
    const redirected = new Response();
    Object.defineProperty(redirected, "redirected", { value: true });
    const count = { used: 48 };
    const deps = counted({
      fetch: () => Promise.resolve(redirected),
      wait: () => Promise.resolve(),
      now: () => 0,
    }, count);
    await deps.fetch("https://api.github.com/user");
    assert.equal(count.used, 50);
    await assert.rejects(deps.fetch("https://api.github.com/user"), OutOfRoom);
  });
});

describe("the usage count of an init request", () => {
  const globals = globalThis as Record<string, unknown>;
  beforeEach(() => {
    globals.WebSocketRequestResponsePair = FakeResponsePair;
  });
  afterEach(() => delete globals.WebSocketRequestResponsePair);

  it("is left to the installation's next other request", async () => {
    let sent = 0;
    const env = {
      QUEUE: {
        idFromName: () => "usage",
        get: () => ({
          fetch: () => {
            sent += 1;
            return Promise.resolve(new Response());
          },
        }),
      },
      NIBFIN_APP_CLIENT_ID: "Iv1.client",
      NIBFIN_APP_PRIVATE_KEY: "KEY",
      NIBFIN_WEBHOOK_SECRET: "SECRET",
    };
    const state = new FakeState();
    const queue = new NibfinQueue(state, env);
    await state.storage.put(countedKey, "2000-01-01");
    const endedAt = Date.now() - 3 * 24 * 60 * 60_000;
    const ran = { stage: "shape" as const, result: "success", repo: "a/b", host: "h" };
    const record = { ...ran, issue: 1, user: ownerId, startedAt: endedAt, endedAt };
    await state.storage.put(recordKey(record, "a"), record);
    const url = "https://w.example/installations/42";
    for (const step of ["plan", "apply", "readback"]) {
      const request = new Request(`${url}/repos/a/b/init/${step}`, { method: "POST" });
      await queue.fetch(request);
      await state.idle();
    }
    assert.equal(sent, 0);
    assert.equal(await state.storage.get(countedKey), "2000-01-01");
    await queue.fetch(new Request(`${url}/nothing`));
    await state.idle();
    assert.equal(sent, 1);
  });
});
