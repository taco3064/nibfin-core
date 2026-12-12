// Turning off "require branches to be up to date" in the Worker's `init`, driven through
// the installation object's routes over a fake GitHub.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import "./fake-cloudflare.test.ts";
import {
  FakeGitHub,
  fullRuleset,
  installationObject,
  type Ruleset,
} from "./fake-init.test.ts";

let logMock: ReturnType<typeof mock.method>;
beforeEach(() => {
  logMock = mock.method(console, "log", () => {});
});
afterEach(() => logMock.mock.restore());

type World = ReturnType<typeof installationObject>;

const checks = (strict: boolean) => ({
  type: "required_status_checks",
  parameters: {
    strict_required_status_checks_policy: strict,
    required_status_checks: [{ context: "CI" }],
  },
});
const extra = (name: string, strict: boolean, source = "Repository"): Ruleset => ({
  ...fullRuleset(),
  name,
  source_type: source,
  rules: [checks(strict)],
});
const protectionPath =
  "/repos/acme/app/branches/main/protection/required_status_checks";
const patch = `PATCH ${protectionPath}`;
const upToDate = (steps: Array<{ id: string }> = []) =>
  steps.filter(({ id }) => id.startsWith("up-to-date"));
const strictOf = (w: World, id: number) =>
  (w.github.rulesets.get(id)!.rules!.find(
    ({ type }) => type === "required_status_checks")!.parameters as
    Record<string, unknown>).strict_required_status_checks_policy;

describe("init turning off up to date", () => {
  it("writes each repository ruleset and the branch protection once", async () => {
    const w = installationObject();
    w.github.rulesets.set(8, extra("second", true)).set(9, extra("third", false));
    // A status check rule without parameters does not require up to date.
    w.github.rulesets.get(9)!.rules!.push({ type: "required_status_checks" });
    w.github.protection = {
      strict: true,
      contexts: ["a", "b"],
      checks: [{ context: "a", app_id: 3 }, { context: "b", app_id: null }],
    };
    const plan = await w.init("plan");
    assert.deepEqual(upToDate(plan.body.steps).map((step) => {
      const { id, target, current, next } = step as Record<string, string>;
      return [id, target, current, next];
    }), [
      ["up-to-date:ruleset:8", "ruleset second", "required", "off"],
      ["up-to-date:ruleset:9", "ruleset third", "off", "off"],
      ["up-to-date:branch-protection", "branch protection of main", "required", "off"],
    ]);
    const apply = await w.init("apply", { hash: plan.body.hash });
    assert.equal(apply.body.state, "applied");
    assert.ok(apply.body.steps!.every((step) => step.done));
    assert.deepEqual(
      w.github.writes().filter((made) => !made.endsWith("/labels")),
      ["PATCH /repos/acme/app", "PUT /repos/acme/app/rulesets/8", patch]);
    assert.equal(strictOf(w, 8), false);
    assert.deepEqual(w.github.rulesets.get(8)!.rules, [checks(false)]);
    assert.deepEqual(w.github.protection, {
      strict: false,
      contexts: ["a", "b"],
      checks: [{ context: "a", app_id: 3 }, { context: "b", app_id: -1 }],
    });
    const read = await w.init("readback");
    assert.equal(read.body.state, "confirmed");
    assert.deepEqual(read.body.upToDate, [
      { source: "repository ruleset", name: "second", strict: false },
      { source: "repository ruleset", name: "third", strict: false },
      { source: "branch protection", name: "branch protection of main", strict: false },
    ]);
  });

  it("reads back what still requires it", async () => {
    const w = installationObject();
    w.github.rulesets.set(8, extra("second", true));
    w.github.protection = { strict: true, contexts: [] };
    const read = await w.init("readback");
    assert.deepEqual([read.status, read.body.code], [409, "NOT_APPLIED"]);
    for (const name of ["second", "branch protection of main"]) {
      assert.ok(read.body.message!.includes(
        `${name} still requires branches to be up to date`), name);
    }
    assert.equal(read.body.steps!.find(
      ({ id }) => id === "up-to-date:ruleset:8")!.state, "required");
  });

  it("keeps the contexts of protection that reports no checks", async () => {
    const w = installationObject();
    w.github.protection = { strict: true, contexts: ["a"] };
    const { apply } = await w.run();
    assert.equal(apply.body.state, "applied");
    assert.deepEqual(w.github.protection, { strict: false, contexts: ["a"] });
  });

  it("does not write protection without its checks", async () => {
    const w = installationObject();
    w.github.protection = { strict: true };
    const { apply } = await w.run();
    assert.equal(apply.body.code, "REPO_UNREADABLE");
    assert.match(apply.body.message!, /did not return its required checks/);
    assert.ok(!w.github.calls.includes(patch));
  });

  it("does not write a ruleset GitHub did not return in full", async () => {
    const w = installationObject();
    w.github.rulesets.set(8, extra("second", true));
    delete w.github.rulesets.get(8)!.bypass_actors;
    const { apply } = await w.run();
    assert.equal(apply.body.code, "REPO_UNREADABLE");
    assert.match(apply.body.message!,
      /turn off up to date in the ruleset second .*settings\/rules\/8/);

    const target = installationObject();
    target.github.rulesets.get(7)!.rules!.push(checks(true));
    delete target.github.rulesets.get(7)!.bypass_actors;
    assert.match((await target.run()).apply.body.message!,
      /turn off up to date in the ruleset main rules/);
  });

  it("only notes the inherited rulesets that require it", async () => {
    const w = installationObject();
    const from = (id: number, name: string, type: string, source: string) =>
      ({ ...extra(name, true, type), source });
    w.github.rulesets
      .set(20, from(20, "org rules", "Organization", "acme"))
      .set(21, from(21, "", "Enterprise", "corp"))
      .set(22, from(22, "unread", "Organization", "acme"))
      .set(23, extra("lax", false, "Organization"));
    w.github.fail["GET /repos/acme/app/rulesets/22"] = { status: 404 };
    // The fake lists rules without their source's name.
    const { fetch } = w.github;
    w.deps.fetch = async (input, init) => {
      const answer = await fetch(input, init);
      if (!(input as string).includes("/rules/branches/")) {
        return answer;
      }
      const rules = await answer.json() as Array<{ ruleset_id: number }>;
      return Response.json(rules.map((rule) => ({
        ...rule,
        ruleset_source: w.github.rulesets.get(rule.ruleset_id)!.source,
      })));
    };
    const plan = await w.init("plan");
    assert.deepEqual(upToDate(plan.body.steps).map(({ id }) => id), ["up-to-date"]);
    const note = (name: string, type: string, source: string, url: string) =>
      `ruleset ${name} of the ${type} ${source} requires branches to be up to date ` +
      `before merging; init does not change it: turn it off at ${url}`;
    const organization = "https://github.com/organizations/acme/settings/rules";
    assert.deepEqual(plan.body.notes!.slice(1, 4), [
      note("org rules", "organization", "acme", `${organization}/20`),
      note("21", "enterprise", "corp", "https://github.com/acme/app/settings/rules"),
      note("22", "organization", "acme", `${organization}/22`),
    ]);
    const read = await w.init("readback");
    assert.deepEqual(read.body.upToDate!.map(({ source, strict }) => [source, strict]), [
      ["organization ruleset", true],
      ["enterprise ruleset", true],
      ["organization ruleset", true],
    ]);
  });

  it("fails on a ruleset rule GitHub does not name", async () => {
    const w = installationObject();
    w.deps.fetch = (input, init) => ((input as string).includes("/rules/branches/")
      ? Promise.resolve(Response.json([checks(true)]))
      : w.github.fetch(input, init));
    const plan = await w.init("plan");
    assert.equal(plan.body.code, "REPO_UNREADABLE");
    assert.match(plan.body.message!, /did not name the ruleset/);
  });

  it("takes a plan 403 or a 404 as no protection", async () => {
    for (const failing of [
      { status: 404 },
      { status: 403, body: { message: "Upgrade to GitHub Pro" } },
    ]) {
      const w = installationObject();
      w.github.fail[`GET ${protectionPath}`] = failing;
      const plan = await w.init("plan");
      assert.deepEqual(upToDate(plan.body.steps).map(({ id }) => id), ["up-to-date"]);
    }
  });

  it("names the code of a failed protection read and write", async () => {
    for (const key of [`GET ${protectionPath}`, patch]) {
      const w = installationObject();
      w.github.protection = { strict: true, contexts: [] };
      w.github.fail[key] = { status: 500 };
      const plan = await w.init("plan");
      const answer = plan.body.code === undefined
        ? await w.init("apply", { hash: plan.body.hash })
        : plan;
      assert.equal(answer.body.code, "GITHUB_API_FAILED", key);
    }
  });

  it("needs Administration write to turn it off", async () => {
    const w = installationObject(new FakeGitHub());
    w.github.administration = "read";
    w.github.protection = { strict: true, contexts: [] };
    const plan = await w.init("plan");
    assert.equal(plan.body.code, "SCOPE_MISSING");
    assert.deepEqual(w.github.writes(), []);
  });
});
