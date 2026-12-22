// The delivery mode and the required CI checks of the Worker's `init`, with the cursor
// that carries the search for them from one request to the next, driven through the
// installation object's routes over a fake GitHub.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import "./fake-cloudflare.test.ts";
import {
  FakeGitHub,
  type FakeWorkflow,
  installationObject,
} from "./fake-init.test.ts";
import {
  decodeCursor,
  filesPerRequest,
  maxCursor,
  modeOf,
  pullRequestTrigger,
} from "./init-checks.ts";

let logMock: ReturnType<typeof mock.method>;
beforeEach(() => {
  logMock = mock.method(console, "log", () => {});
});
afterEach(() => logMock.mock.restore());

type World = ReturnType<typeof installationObject>;
type Answer = Awaited<ReturnType<World["init"]>>;

const checksId = "ruleset:status-checks";
const checksStep = (answer: Answer) =>
  answer.body.steps!.find(({ id }) => id === checksId)!;
const workflow = (id: number, more: Partial<FakeWorkflow> = {}): FakeWorkflow =>
  ({ id, name: `W${id}`, file: `w${id}.yml`, jobs: [`job ${id}`], app: 15, ...more });
const waiting = (...workflows: FakeWorkflow[]) =>
  installationObject(new FakeGitHub().withCi(...workflows));
const fileReads = (w: World) =>
  w.github.calls.filter((call) => /contents\/\.github\/workflows\//.test(call));
const required = (w: World) => [...w.github.rulesets.values()].flatMap((ruleset) =>
  ruleset.rules!.flatMap((rule) => (rule.type === "required_status_checks"
    ? [rule.parameters as Record<string, unknown>]
    : [])));
const encode = (value: unknown) =>
  Buffer.from(JSON.stringify(value)).toString("base64url");
const decode = (cursor: string) =>
  JSON.parse(Buffer.from(cursor, "base64url").toString()) as
    { h: string; w: Record<string, unknown> };

describe("init of a repository whose delivery waits for CI", () => {
  const skipping = () => waiting(
    workflow(1, { jobs: ["build", "lint", "build", ""] }),
    workflow(2, { text: "on:\n  pull_request:\n    paths: [src/**]\n" }),
    workflow(3, { jobs: undefined }),
    workflow(4, { text: "on: [push]\n" }),
    workflow(5, { file: "nibfin-job.yml" }),
    workflow(6, { state: "disabled_manually" }),
    workflow(7, { file: "nested/w.yml" }),
    workflow(8, { jobs: ["build", "e2e"], app: undefined }),
    // A job GitHub does not name.
    workflow(9, { jobs: [null as unknown as string] }),
  );

  it("requires the jobs of the workflows that run on every pull request", async () => {
    const w = skipping();
    // More workflow files than one request reads.
    const first = await w.init("plan");
    assert.deepEqual([first.body.state, first.body.hash], ["partial", undefined]);
    const plan = await w.init("plan", { discovery: first.body.discovery });
    assert.equal(plan.body.state, "planned");
    const step = checksStep(plan);
    assert.deepEqual([step.action, step.detail, step.current, step.next], [
      "require status check build, lint, e2e", "added to the existing ruleset",
      "absent", "present",
    ]);
    assert.deepEqual(plan.body.notes!.slice(1), [
      "workflow W2 (.github/workflows/w2.yml) is not a required check: it does not " +
        "run on every pull request",
      "workflow W3 (.github/workflows/w3.yml) is not a required check: no run on a " +
        "pull request yet; run init again (the init tool in a chat, or gh nibfin " +
        "init -R acme/app " +
        "in a terminal) after it has run on one",
      "workflow W9 (.github/workflows/w9.yml) is not a required check: no run on a " +
        "pull request yet; run init again (the init tool in a chat, or gh nibfin " +
        "init -R acme/app " +
        "in a terminal) after it has run on one",
    ]);

    w.github.calls = [];
    const { hash, discovery } = plan.body;
    const apply = await w.init("apply", { hash, discovery });
    assert.equal(apply.body.state, "applied");
    assert.equal(apply.body.discovery, discovery);
    assert.deepEqual(fileReads(w), []);
    assert.deepEqual(required(w), [{
      strict_required_status_checks_policy: false,
      do_not_enforce_on_create: false,
      required_status_checks: [
        { context: "build", integration_id: 15 },
        { context: "lint", integration_id: 15 },
        { context: "e2e" },
      ],
    }]);

    const read = await w.init("readback", { discovery });
    assert.equal(read.body.state, "confirmed");
    assert.equal(read.body.discovery, discovery);
    assert.deepEqual(fileReads(w), []);
    assert.equal(checksStep(read).state, "present");
    assert.deepEqual(read.body.ruleset!.requiredChecks, ["build", "lint", "e2e"]);
    // The checks' rule is a new source of up to date, which is off.
    assert.deepEqual(read.body.upToDate,
      [{ source: "repository ruleset", name: "main rules", strict: false }]);

    const again = await w.init("plan", { discovery });
    assert.ok(again.body.steps!.filter(({ id }) => id !== "register")
      .every(({ id, noChange }) => noChange === true || id.startsWith("label:")));
    assert.equal(checksStep(again).detail, "");
  });

  it("says which of the required jobs it adds, and reads them back", async () => {
    const w = waiting(workflow(1, { jobs: ["build", "lint"] }));
    w.github.rulesets.get(7)!.rules!.push({
      type: "required_status_checks",
      parameters: { required_status_checks: [{ context: "build" }] },
    });
    const plan = await w.init("plan");
    assert.equal(checksStep(plan).detail, "add lint; added to the existing ruleset");
    const read = await w.init("readback");
    assert.deepEqual([read.status, read.body.code], [409, "NOT_APPLIED"]);
    assert.match(read.body.message!, /lacks: require status check lint/);
    assert.equal(checksStep(read).state, "absent");
    assert.ok(read.body.discovery);
  });

  it("adds none without a CI job, and says to set one", async () => {
    const w = installationObject(new FakeGitHub().unprotected().withCi());
    const plan = await w.init("plan");
    const url = "https://github.com/acme/app/settings/rules";
    const step = checksStep(plan);
    assert.deepEqual([step.action, step.current, step.detail], [
      "no required status check", "not set",
      "no CI job was found, so none is added; set the required status check " +
        `yourself at ${url}`,
    ]);
    assert.match(plan.body.notes![1], /no CI job of acme\/app that runs on every/);
    assert.match(plan.body.notes![1],
      /the init tool in a chat, or gh nibfin init -R acme\/app in a terminal\) after CI/);
    assert.doesNotMatch(plan.body.notes![1], /run gh nibfin init again/);
    assert.equal((await w.init("apply", { hash: plan.body.hash })).body.state,
      "applied");
    assert.deepEqual(required(w), []);
    const read = await w.init("readback");
    // The ruleset there is now has its own settings page.
    assert.equal(checksStep(read).state,
      `not set: no CI job found, set the required status check yourself at ${url}/900`);
    assert.match(read.body.notes![1], /no CI job/);
  });

  it("resumes with the same hash after creating the ruleset", async () => {
    const w = installationObject(
      new FakeGitHub().unprotected().withOldWorkflows().withCi(workflow(1)));
    const plan = await w.init("plan");
    w.github.fail["POST /repos/acme/app/pulls"] = { status: 500, times: 4 };
    const { hash } = plan.body;
    assert.equal((await w.init("apply", { hash })).body.code, "REPO_WRITE_FAILED");
    assert.equal(required(w).length, 1);
    assert.equal((await w.init("apply", { hash })).body.state, "applied");
  });

  it("hashes the jobs it would require, not those someone else does", async () => {
    const w = waiting(workflow(1));
    const plan = await w.init("plan");
    w.github.rulesets.set(3, {
      name: "org",
      enforcement: "active",
      source_type: "Organization",
      rules: [{
        type: "required_status_checks",
        parameters: { required_status_checks: [{ context: "other" }] },
      }],
    });
    assert.equal((await w.init("plan")).body.hash, plan.body.hash);
    w.github.actions[0].jobs = ["job 1", "new"];
    assert.notEqual((await w.init("plan")).body.hash, plan.body.hash);
  });

  it("reads every page of the workflows' jobs", async () => {
    const jobs = Array.from({ length: 101 }, (_, at) => `j${at}`);
    const w = waiting(workflow(1, { jobs }));
    const step = checksStep(await w.init("plan"));
    assert.match(step.action!, /j100$/);
  });

  it("reads every page of the workflows", async () => {
    const others = Array.from({ length: 100 },
      (_, at) => workflow(at + 2, { state: "disabled_manually" }));
    const w = waiting(...others, workflow(1));
    assert.equal(checksStep(await w.init("plan")).action,
      "require status check job 1");
  });

  it("passes over a listed workflow the default branch has no file of", async () => {
    const w = waiting(workflow(1));
    delete w.github.files[".github/workflows/w1.yml"];
    const plan = await w.init("plan");
    assert.equal(checksStep(plan).action, "no required status check");
    assert.deepEqual(decode(plan.body.discovery!).w, { 1: "notPullRequest" });
  });

  it("reads no workflow for a user who is not an admin", async () => {
    const w = waiting(workflow(1));
    w.github.admin = false;
    const plan = await w.init("plan", { discovery: encode({ h: "c0", w: {} }) });
    assert.equal(plan.body.state, "planned");
    assert.equal(plan.body.discovery, undefined);
    assert.ok(!w.github.calls.some((call) => call.includes("settings.json")));
  });

  it("reads no mode or workflow on a plan without rulesets", async () => {
    const w = waiting(workflow(1));
    w.github.fail["GET /repos/acme/app/rules/branches/main"] = {
      status: 403, body: { message: "Upgrade to GitHub Pro" },
    };
    const plan = await w.init("plan");
    assert.equal(plan.body.discovery, undefined);
    assert.ok(!w.github.calls.some((call) => /settings\.json|actions/.test(call)));
  });

  it("fails on what it cannot read", async () => {
    const unreadable = async (
      change: (github: FakeGitHub) => void,
      message: RegExp,
      code = "WORKFLOWS_UNREADABLE",
    ) => {
      const w = waiting(workflow(1));
      change(w.github);
      const plan = await w.init("plan");
      assert.equal(plan.body.code, code, plan.body.message);
      assert.match(plan.body.message!, message);
    };
    for (const path of [
      "actions/workflows", "actions/workflows/1/runs", "actions/runs/1/jobs",
      "check-runs/1000", "contents/.github/workflows/w1.yml",
    ]) {
      await unreadable((github) => {
        github.fail[`GET /repos/acme/app/${path}`] = { status: 403 };
      }, /\(403\)/);
    }
    const file = ".github/workflows/w1.yml";
    await unreadable((github) => (github.files[file] = "on: [\n"), /w1\.yml.*parse/);
    await unreadable(
      (github) => (github.files[file] = { type: "file", encoding: "none" }),
      /did not return its content/);
    await unreadable(
      (github) => (github.files[file] = {
        type: "file", encoding: "base64", content: "%",
      }),
      /not a file/);
    await unreadable(
      (github) => (github.files[file] = { type: "file", encoding: "utf-8" }),
      /not a file/);
    await unreadable(
      (github) => (github.actions[0].jobs = ["n".repeat(maxCursor)]),
      new RegExp(`at most ${maxCursor}`));
    await unreadable((github) => {
      github.fail["GET /repos/acme/app/contents/.nibfin/settings.json"] =
        { status: 500 };
    }, /settings\.json/, "REPO_UNREADABLE");
    await unreadable(
      (github) => github.refs.delete("main"), /does not exist/, "REPO_UNREADABLE");
  });
});

describe("the discovery cursor", () => {
  const count = 2 * filesPerRequest + 2;
  const many = () => waiting(
    ...Array.from({ length: count }, (_, at) => workflow(at + 1)));

  it("continues a plan over several requests without reading again", async () => {
    const w = many();
    const read: string[] = [];
    let discovery: string | undefined;
    const sizes: number[] = [];
    let plan = await w.init("plan");
    while (plan.body.state === "partial") {
      assert.equal(plan.body.hash, undefined);
      assert.ok(plan.count <= 50);
      read.push(...fileReads(w));
      w.github.calls = [];
      discovery = plan.body.discovery;
      sizes.push(Object.keys(decode(discovery!).w).length);
      plan = await w.init("plan", { discovery });
    }
    read.push(...fileReads(w));
    assert.deepEqual(sizes, [filesPerRequest, 2 * filesPerRequest]);
    assert.equal(new Set(read).size, count);
    assert.equal(read.length, count);
    assert.ok(plan.body.hash);
    assert.match(checksStep(plan).action!, new RegExp(`job ${count}$`));
  });

  it("caps an apply before any write, and a read-back", async () => {
    const w = many();
    const apply = await w.init("apply", { hash: "0".repeat(64) });
    assert.deepEqual([apply.body.state, apply.body.steps], ["partial", []]);
    assert.ok(apply.body.discovery);
    assert.deepEqual(w.github.writes(), []);
    const read = await w.init("readback");
    assert.equal(read.body.state, "partial");
    assert.ok(read.body.discovery);
  });

  it("keeps the progress when the subrequests run out", async () => {
    const w = many();
    const cut = await w.init("plan", { used: "30" });
    assert.deepEqual([cut.body.state, cut.count], ["partial", 50]);
    const done = Object.keys(decode(cut.body.discovery!).w).length;
    assert.ok(done > 0 && done < filesPerRequest);
    // Before the search is reached, what the caller passed is answered again.
    const earlier = await w.init("plan",
      { used: "45", discovery: cut.body.discovery });
    assert.equal(earlier.body.discovery, cut.body.discovery);
  });

  it("starts again for another head or an unusable cursor", async () => {
    const w = waiting(workflow(1));
    const good = (await w.init("plan")).body.discovery!;
    for (const discovery of [
      encode({ h: "c9", w: decode(good).w }),
      "not a cursor",
      encode([]),
      encode({ h: "c0" }),
      encode({ h: "c0", w: { x: "noRun" } }),
      encode({ h: "c0", w: { 1: [] } }),
      encode({ h: "c0", w: { 1: [["", 0]] } }),
      "A".repeat(maxCursor + 1),
    ]) {
      w.github.calls = [];
      const plan = await w.init("plan", { discovery });
      assert.equal(plan.body.discovery, good, discovery);
      assert.equal(fileReads(w).length, 1);
    }
    assert.equal(decodeCursor(5), undefined);
  });

  it("drops what is no longer listed", async () => {
    const w = waiting(workflow(1));
    const real = await w.init("plan");
    const { h, w: results } = decode(real.body.discovery!);
    const discovery = encode({ h, w: { ...results, 99: [["ghost", 1]] } });
    const plan = await w.init("plan", { discovery });
    assert.equal(plan.body.hash, real.body.hash);
    assert.equal(plan.body.discovery, real.body.discovery);
  });

  it("proposes the names of an edited cursor under another hash", async () => {
    const w = waiting(workflow(1));
    const real = await w.init("plan");
    const discovery = encode({ h: "c0", w: { 1: [["edited ✓", 0]] } });
    const plan = await w.init("plan", { discovery });
    assert.equal(checksStep(plan).action, "require status check edited ✓");
    assert.notEqual(plan.body.hash, real.body.hash);
    const refused = await w.init("apply", { hash: real.body.hash, discovery });
    assert.equal(refused.body.code, "PLAN_CHANGED");
    assert.equal(refused.body.plan!.discovery, discovery);
  });

  it("is rediscovered by an apply without it", async () => {
    const w = waiting(workflow(1));
    const { hash } = (await w.init("plan")).body;
    w.github.calls = [];
    assert.equal((await w.init("apply", { hash })).body.state, "applied");
    assert.equal(fileReads(w).length, 1);
  });

  it("takes an empty body and refuses one that is not an object", async () => {
    const w = waiting();
    for (const step of ["plan", "readback"]) {
      assert.notEqual((await w.init(step, { raw: "" })).body.code, "BODY_INVALID");
      assert.equal((await w.init(step, { raw: "[]" })).body.code, "BODY_INVALID");
    }
  });
});

describe("the delivery mode of init", () => {
  const where = { repo: "acme/app", branch: "main" };

  it("waits for CI only when the settings say so", () => {
    assert.deepEqual(modeOf({ text: '{"waitForCi": true}' }, false, where),
      { afterMerge: false });
    for (const text of ["{}", '{"waitForCi": false}', '{"WaitForCi": true}']) {
      assert.deepEqual(modeOf({ text }, false, where), { afterMerge: true });
    }
    assert.deepEqual(modeOf(undefined, false, where), { afterMerge: true });
  });

  it("counts settings it cannot read as after-merge mode, with a note", () => {
    for (const [settings, why] of [
      [{ text: "{" }, /cannot be parsed \(.*JSON/],
      [{ text: "[]" }, /not a JSON object/],
      [{ text: "null" }, /not a JSON object/],
      [{ text: '{"waitForCi": null}' }, /waitForCi is not a boolean/],
      [{ problem: "not-file" }, /it is not a file/],
      [{ problem: "too-large" }, /content inline/],
    ] as const) {
      const mode = modeOf(settings, false, where);
      assert.equal(mode.afterMerge, true);
      assert.match(mode.note!, why);
    }
    assert.match(modeOf(undefined, true, where).note!,
      /^\.nibfin\.json at the root of main of acme\/app is no longer read/);
  });

  it("reads the old root file only to say it is no longer read", async () => {
    const w = installationObject();
    w.github.files[".nibfin.json"] = '{"waitForCi": true}';
    const plan = await w.init("plan");
    assert.match(plan.body.notes![1], /move it to \.nibfin\/settings\.json/);
    assert.equal(plan.body.discovery, undefined);
  });
});

describe("the pull request trigger of a workflow", () => {
  const trigger = (text: string) => pullRequestTrigger(text, "main");
  const every = { on: true, every: true };
  const filtered = { on: true, every: false };
  const none = { on: false, every: false };

  it("reads on: as a string, a list or a map", () => {
    assert.deepEqual(trigger("on: pull_request"), every);
    assert.deepEqual(trigger("on: [push, pull_request]"), every);
    assert.deepEqual(trigger("on:\n  pull_request:\n"), every);
    assert.deepEqual(trigger("on:\n  pull_request: {}\n"), every);
    for (const text of ["", "name: x", "on:", "on: push", "on: {push: {}}"]) {
      assert.deepEqual(trigger(text), none, text);
    }
  });

  it("finds the filters that let GitHub skip it", () => {
    const filter = (line: string) => trigger(`on:\n  pull_request:\n    ${line}\n`);
    for (const line of [
      "paths: [a]", "paths-ignore: [a]", "branches-ignore: [a]", "branches: [dev]",
      "types: [opened]", "branches: {a: b}",
    ]) {
      assert.deepEqual(filter(line), filtered, line);
    }
    for (const line of [
      "branches: [main]", "branches: main", "types: [opened, synchronize]",
    ]) {
      assert.deepEqual(filter(line), every, line);
    }
  });

  it("refuses what is no workflow", () => {
    for (const text of ["on: [", "- a", "on: [{a: b}]", "on: *missing"]) {
      assert.throws(() => trigger(text), text);
    }
  });
});
