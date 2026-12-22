// The repository settings and default-branch ruleset of the Worker's `init`, driven
// through the installation object's routes over a fake GitHub: the cases of
// `gh nibfin init` that run in the Worker, and the ruleset helpers.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import "./fake-cloudflare.test.ts";
import {
  FakeGitHub,
  fullRuleset,
  installationObject,
  type Ruleset,
} from "./fake-init.test.ts";
import { call, CallFailed } from "./github.ts";
import {
  complete,
  completedRuleset,
  missingOf,
  nothingMissing,
  summarize,
} from "./init-ruleset.ts";
import { allowedMerges, settingsOf, settingSteps } from "./init-settings.ts";

let logMock: ReturnType<typeof mock.method>;
beforeEach(() => {
  logMock = mock.method(console, "log", () => {});
});
afterEach(() => logMock.mock.restore());

const afterMergeDetail = (then: string) =>
  'the repository uses after-merge delivery (no "waitForCi": true in ' +
  `.nibfin/settings.json on main), so init adds no required status check; ${then}`;

const settingIds = [
  "setting:pull_request_creation_policy",
  "setting:delete_branch_on_merge",
  "setting:merge_method",
];
const ruleIds = [
  "pull-request", "stale-approvals", "conversations", "status-checks", "force-push",
  "deletion",
].map((name) => `ruleset:${name}`);
const written = ruleIds.filter((id) => id !== "ruleset:status-checks");

const settingsPath = "PATCH /repos/acme/app";
const rulesPath = "GET /repos/acme/app/rules/branches/main";
const createPath = "POST /repos/acme/app/rulesets";
const planGated = {
  message: "Upgrade to GitHub Pro or make this repository public to enable this feature.",
};

type World = ReturnType<typeof installationObject>;
const unprotected = () => installationObject(new FakeGitHub().unprotected());
const protection = (steps: Array<{ id: string }> = []) =>
  steps.filter(({ id }) => /^(setting|ruleset):/.test(id));
const changing = (steps: Array<{ id: string; noChange?: boolean }> = []) =>
  protection(steps).filter((step) => !(step as { noChange?: boolean }).noChange)
    .map(({ id }) => id);
const protectionWrites = (w: World) =>
  w.github.writes().filter((made) => !made.endsWith("/labels"));
const rulesOf = (ruleset: Ruleset) => ruleset.rules!.map(({ type }) => type);

describe("init of a repository's settings and ruleset", () => {
  it("changes every setting and creates the ruleset, and nothing again", async () => {
    const w = unprotected();
    const { plan, apply } = await w.run();
    assert.deepEqual(protection(plan.body.steps).map(({ id }) => id),
      [...settingIds, ...ruleIds]);
    assert.deepEqual(changing(plan.body.steps), [...settingIds, ...written]);
    assert.deepEqual(
      protection(plan.body.steps).slice(0, 3).map((step) =>
        [(step as { current?: string }).current, (step as { next?: string }).next]),
      [["all", "collaborators_only"], ["true", "false"],
        ["merge, squash, rebase", "rebase"]]);
    const checks = plan.body.steps!.find((step) => step.id === "ruleset:status-checks")!;
    assert.deepEqual([checks.current, checks.detail], ["not set",
      afterMergeDetail("merges do not wait for PR CI")]);
    assert.equal(checks.target, "ruleset Nibfin protected default branch");

    assert.equal(apply.body.state, "applied");
    assert.ok(apply.body.steps!.every((step) => step.done));
    assert.deepEqual(protectionWrites(w), [settingsPath, createPath]);
    assert.deepEqual(w.github.settings, {
      pull_request_creation_policy: "collaborators_only",
      delete_branch_on_merge: false,
      allow_rebase_merge: true,
      allow_squash_merge: false,
      allow_merge_commit: false,
      visibility: "public",
    });
    const [ruleset] = w.github.rulesets.values();
    assert.deepEqual(ruleset, {
      name: "Nibfin protected default branch",
      target: "branch",
      enforcement: "active",
      source_type: "Repository",
      bypass_actors: [],
      conditions: { ref_name: { include: ["~DEFAULT_BRANCH"], exclude: [] } },
      rules: [
        {
          type: "pull_request",
          parameters: {
            required_approving_review_count: 0,
            dismiss_stale_reviews_on_push: true,
            require_code_owner_review: false,
            require_last_push_approval: false,
            required_review_thread_resolution: true,
            allowed_merge_methods: ["merge", "squash", "rebase"],
          },
        },
        { type: "non_fast_forward" },
        { type: "deletion" },
      ],
    });

    const read = await w.init("readback");
    assert.equal(read.body.state, "confirmed");
    assert.equal(read.body.pullRequestCreation, "collaborators_only");
    assert.equal(read.body.deleteBranchOnMerge, false);
    assert.deepEqual(read.body.mergeMethods, ["rebase"]);
    assert.equal(read.body.visibility, "public");
    assert.deepEqual(read.body.ruleset, {
      available: true,
      name: "Nibfin protected default branch",
      url: "https://github.com/acme/app/settings/rules/900",
      rules: ["pull_request", "non_fast_forward", "deletion"],
      requiredChecks: [],
    });
    assert.equal(read.body.manual!.url, "https://github.com/acme/app/settings");
    assert.match(read.body.manual!.instruction, /Issues → Creation allowed by/);

    w.github.calls = [];
    const again = await w.run();
    assert.deepEqual(changing(again.plan.body.steps), []);
    assert.deepEqual(w.github.writes(), [settingsPath]);
  });

  it("adds to an existing ruleset only what is missing", async () => {
    const w = installationObject();
    const ruleset = fullRuleset();
    const checks = {
      type: "required_status_checks",
      parameters: {
        strict_required_status_checks_policy: true,
        required_status_checks: [{ context: "CI" }],
      },
    };
    ruleset.rules = [
      {
        type: "pull_request",
        parameters: {
          required_approving_review_count: 1,
          dismiss_stale_reviews_on_push: true,
          required_review_thread_resolution: false,
          allowed_merge_methods: ["rebase"],
        },
      },
      checks,
      { type: "non_fast_forward" },
    ];
    ruleset.bypass_actors = [{ actor_id: 5 }];
    ruleset._links = { html: { href: "https://github.com/acme/app/rules/4" } };
    w.github.rulesets = new Map([
      [9, { ...fullRuleset(), name: "later", rules: [{ type: "creation" }] }],
      [4, ruleset],
      [2, { ...fullRuleset(), enforcement: "disabled" }],
    ]);
    const later = structuredClone(w.github.rulesets.get(9));
    const { plan, apply } = await w.run();
    assert.deepEqual(changing(plan.body.steps),
      ["ruleset:conversations", "ruleset:deletion"]);
    const step = plan.body.steps!.find((found) => found.id === "ruleset:deletion")!;
    assert.deepEqual([step.target, step.detail],
      ["ruleset main rules", "added to the existing ruleset"]);
    const required = plan.body.steps!.find((found) => found.id === ruleIds[3])!;
    assert.deepEqual([required.current, required.detail],
      ["present",
        afterMergeDetail("those already required are kept as they are")]);
    assert.equal(apply.body.state, "applied");
    assert.deepEqual(protectionWrites(w),
      [settingsPath, "PUT /repos/acme/app/rulesets/4"]);

    const after = w.github.rulesets.get(4)!;
    assert.deepEqual(rulesOf(after),
      ["pull_request", "required_status_checks", "non_fast_forward", "deletion"]);
    assert.deepEqual(after.rules![0].parameters, {
      required_approving_review_count: 1,
      dismiss_stale_reviews_on_push: true,
      required_review_thread_resolution: true,
      allowed_merge_methods: ["rebase"],
    });
    // Only up to date changes in the status check rule, in the same one write.
    assert.deepEqual(after.rules![1], {
      ...checks,
      parameters: {
        ...checks.parameters,
        strict_required_status_checks_policy: false,
      },
    });
    assert.deepEqual(
      apply.body.steps!.filter(({ id }) => id.startsWith("up-to-date")),
      [{ id: "up-to-date:ruleset:4", done: true }]);
    assert.deepEqual(after.bypass_actors, [{ actor_id: 5 }]);
    assert.equal(after._links, undefined);
    assert.deepEqual(w.github.rulesets.get(9), later);

    const read = await w.init("readback");
    assert.equal(read.body.state, "confirmed");
    assert.deepEqual(read.body.ruleset!.requiredChecks, ["CI"]);
  });

  it("gives a ruleset without a pull request rule the whole rule", async () => {
    const w = installationObject();
    w.github.rulesets.get(7)!.rules =
      [{ type: "non_fast_forward" }, { type: "deletion" }];
    const { plan } = await w.run();
    assert.deepEqual(changing(plan.body.steps), ruleIds.slice(0, 3));
    assert.deepEqual(rulesOf(w.github.rulesets.get(7)!),
      ["non_fast_forward", "deletion", "pull_request"]);
    assert.equal((await w.init("readback")).body.state, "confirmed");
  });

  it("counts inherited rules as present", async () => {
    const w = installationObject();
    w.github.rulesets.get(7)!.source_type = "Organization";
    const { plan } = await w.run();
    assert.deepEqual(changing(plan.body.steps), []);
    assert.equal(plan.body.steps!.find((step) => step.id === ruleIds[0])!.target,
      "ruleset default branch");
    assert.deepEqual(protectionWrites(w), [settingsPath]);
  });

  it("writes no ruleset on a plan without rulesets", async () => {
    const w = unprotected();
    w.github.settings.visibility = undefined;
    w.github.settings.private = true;
    w.github.fail[rulesPath] = { status: 403, body: planGated };
    const plan = await w.init("plan");
    // The read is tried four times before the answer counts (R4.37).
    assert.equal(w.github.calls.filter((made) => made === rulesPath).length, 4);
    assert.deepEqual(changing(plan.body.steps), settingIds);
    const step = protection(plan.body.steps).at(-1)!;
    assert.equal(step.id, "ruleset:unavailable");
    assert.match(plan.body.notes![1], /has no rulesets \(GitHub answers 403\)/);
    assert.match(plan.body.notes![1],
      /the init tool in a chat, or gh nibfin init -R acme\/app in a terminal\)$/);
    assert.doesNotMatch(plan.body.notes![1], /run gh nibfin init again/);
    const apply = await w.init("apply", { hash: plan.body.hash });
    assert.equal(apply.body.state, "applied");
    assert.deepEqual(protectionWrites(w), [settingsPath]);
    const read = await w.init("readback");
    assert.equal(read.body.state, "confirmed");
    assert.equal(read.body.visibility, "private");
    assert.deepEqual(read.body.ruleset, { available: false });
    assert.match(read.body.steps!.find(({ id }) => id === step.id)!.state!,
      /does not support rulesets/);
    assert.match(read.body.notes![1], /has no rulesets/);
  });

  it("reads a missing rules answer as no rules, and fails on another one", async () => {
    const w = unprotected();
    w.github.fail[rulesPath] = { status: 404 };
    const plan = await w.init("plan");
    assert.deepEqual(changing(plan.body.steps), [...settingIds, ...written]);
    for (const failing of [
      { status: 403, body: { message: "Resource not accessible by integration" } },
      { status: 500 },
      { status: 200, body: {} },
    ]) {
      w.github.fail[rulesPath] = failing;
      assert.equal((await w.init("plan")).body.code, "GITHUB_API_FAILED");
    }
  });

  it("reads every page of the rules", async () => {
    const w = installationObject();
    w.github.rulesets.get(7)!.rules!.unshift(
      ...Array.from({ length: 100 }, () => ({ type: "creation" })));
    assert.deepEqual(changing((await w.init("plan")).body.steps), []);
  });

  it("does not write back a ruleset GitHub did not return in full", async () => {
    const w = installationObject();
    const ruleset = w.github.rulesets.get(7)!;
    ruleset.rules!.pop();
    delete ruleset.bypass_actors;
    const { apply } = await w.run();
    assert.deepEqual([apply.status, apply.body.code], [502, "REPO_UNREADABLE"]);
    assert.match(apply.body.message!, /did not return its bypass_actors/);
    assert.match(apply.body.message!, /settings\/rules\/7/);
    assert.deepEqual(protectionWrites(w), [settingsPath]);
  });

  it("takes a create that others did, and fails when the rules stay", async () => {
    const lost = unprotected();
    lost.github.fail[createPath] = { status: 422, applied: true };
    assert.equal((await lost.run()).apply.body.state, "applied");
    assert.equal(lost.github.calls.filter((made) => made === createPath).length, 1);

    for (const status of [422, 500]) {
      const w = unprotected();
      w.github.fail[createPath] = { status };
      const { apply } = await w.run();
      assert.equal(apply.body.code, "GITHUB_API_FAILED");
      assert.match(apply.body.message!, /ruleset Nibfin protected default branch/);
    }
  });

  it("names the code of a failed settings write and ruleset call", async () => {
    for (const key of [
      settingsPath,
      "GET /repos/acme/app/rulesets/7",
      "PUT /repos/acme/app/rulesets/7",
    ]) {
      const w = installationObject();
      w.github.settings.delete_branch_on_merge = true;
      w.github.rulesets.get(7)!.rules!.pop();
      w.github.fail[key] = { status: 500 };
      const plan = await w.init("plan");
      const answer = plan.body.code === undefined
        ? await w.init("apply", { hash: plan.body.hash })
        : plan;
      assert.equal(answer.body.code, "GITHUB_API_FAILED", key);
    }
  });

  it("reads back what differs as not applied", async () => {
    const w = unprotected();
    await w.run();
    w.github.unprotected();
    const read = await w.init("readback");
    assert.deepEqual([read.status, read.body.code], [409, "NOT_APPLIED"]);
    for (const problem of [
      "pull_request_creation_policy is all",
      "delete_branch_on_merge is true",
      "merge methods are merge, squash, rebase, want rebase only",
      "the default branch lacks: block force push",
    ]) {
      assert.ok(read.body.message!.includes(problem), problem);
    }
    const force = read.body.steps!.find(({ id }) => id === "ruleset:force-push")!;
    assert.deepEqual([force.confirmed, force.state], [false, "absent"]);
    assert.equal(read.body.pullRequestCreation, "all");
  });

  it("changes settings GitHub does not report and reads them back so", async () => {
    const w = installationObject();
    w.github.settings = { delete_branch_on_merge: false };
    const { plan, apply } = await w.run();
    assert.deepEqual(changing(plan.body.steps),
      [settingIds[0], settingIds[2]]);
    assert.equal(apply.body.state, "applied");
    w.github.settings = { delete_branch_on_merge: false };
    const read = await w.init("readback");
    assert.match(read.body.message!, /does not report pull_request_creation_policy/);
    assert.match(read.body.message!, /merge methods are not reported by GitHub/);
    assert.equal(read.body.pullRequestCreation, "not reported by GitHub");
  });

  it("sets both fields when drifted and rewrites only them when they hold", async () => {
    const w = installationObject();
    w.github.settings = {
      pull_request_creation_policy: "all",
      delete_branch_on_merge: true,
      allow_rebase_merge: true,
      allow_squash_merge: false,
      allow_merge_commit: false,
    };
    const { plan, apply } = await w.run();
    assert.deepEqual(changing(plan.body.steps), [settingIds[0], settingIds[1]]);
    assert.equal(apply.body.state, "applied");
    assert.equal(w.github.settings.pull_request_creation_policy, "collaborators_only");
    assert.equal(w.github.settings.delete_branch_on_merge, false);
    const read = await w.init("readback");
    assert.equal(read.body.pullRequestCreation, "collaborators_only");
    assert.equal(read.body.deleteBranchOnMerge, false);
    w.github.calls = [];
    const again = await w.run();
    const left = changing(again.plan.body.steps);
    assert.deepEqual(left.filter((id) => settingIds.includes(id)), []);
    assert.deepEqual(w.github.writes(), [settingsPath]);
  });

  const driftedSettings = {
    pull_request_creation_policy: "all",
    delete_branch_on_merge: true,
    allow_rebase_merge: true,
    allow_squash_merge: true,
    allow_merge_commit: true,
  };
  const holding = {
    pull_request_creation_policy: "collaborators_only",
    delete_branch_on_merge: false,
  };

  it("writes both fields a stale read reports as holding", async () => {
    const w = installationObject();
    w.github.settings = { ...driftedSettings };
    w.github.staleRead = { ...holding };
    const { apply } = await w.run();
    assert.equal(apply.body.state, "applied");
    assert.deepEqual(w.github.patches, [{
      ...holding,
      allow_rebase_merge: true,
      allow_squash_merge: false,
      allow_merge_commit: false,
    }]);
    assert.deepEqual(w.github.settings, {
      ...holding,
      allow_rebase_merge: true,
      allow_squash_merge: false,
      allow_merge_commit: false,
    });
  });

  it("sends the full settings PATCH when the read reports all holding", async () => {
    const w = installationObject();
    await w.run();
    const plan = await w.init("plan");
    const changes = changing(plan.body.steps);
    assert.deepEqual(changes.filter((id) => settingIds.includes(id)), []);
    w.github.calls = [];
    w.github.patches = [];
    const apply = await w.init("apply", { hash: plan.body.hash });
    assert.equal(apply.body.state, "applied");
    assert.deepEqual(apply.body.steps, []);
    assert.deepEqual(w.github.patches, [{
      ...holding,
      allow_rebase_merge: true,
      allow_squash_merge: false,
      allow_merge_commit: false,
    }]);
  });

  it("fails apply when the answer to a write after a converged read drifts", async () => {
    const w = installationObject();
    const plan = await w.init("plan");
    w.github.settings = { ...driftedSettings };
    w.github.staleRead = { ...holding };
    w.github.ignoredWrites = ["delete_branch_on_merge"];
    const apply = await w.init("apply", { hash: plan.body.hash });
    assert.deepEqual([apply.status, apply.body.code], [409, "NOT_APPLIED"]);
    assert.match(apply.body.message!, /delete_branch_on_merge is true/);
    assert.doesNotMatch(apply.body.message!, /pull_request_creation_policy/);
  });

  it("writes no settings without Administration write when converged", async () => {
    const w = installationObject();
    w.github.administration = "read";
    const plan = await w.init("plan");
    w.github.calls = [];
    const apply = await w.init("apply", { hash: plan.body.hash });
    assert.equal(apply.body.state, "applied");
    assert.deepEqual(w.github.patches, []);
    assert.ok(!w.github.writes().includes(settingsPath));
  });

  it("fails apply naming both fields a stale read hid and GitHub ignored", async () => {
    const w = installationObject();
    w.github.settings = { ...driftedSettings };
    w.github.staleRead = { ...holding };
    w.github.ignoredWrites = Object.keys(holding);
    w.github.rulesets.get(7)!.rules!.pop();
    const plan = await w.init("plan");
    const apply = await w.init("apply", { hash: plan.body.hash });
    assert.deepEqual([apply.status, apply.body.code], [409, "NOT_APPLIED"]);
    assert.match(apply.body.message!, /pull_request_creation_policy is all/);
    assert.match(apply.body.message!, /delete_branch_on_merge is true/);
    assert.ok(w.github.writes().includes("PUT /repos/acme/app/rulesets/7"));
  });

  it("fails apply and read-back naming both fields GitHub ignored", async () => {
    const w = installationObject();
    w.github.settings = { ...driftedSettings };
    w.github.ignoredWrites = Object.keys(holding);
    const plan = await w.init("plan");
    const apply = await w.init("apply", { hash: plan.body.hash });
    assert.deepEqual([apply.status, apply.body.code], [409, "NOT_APPLIED"]);
    const read = await w.init("readback");
    for (const answer of [apply, read]) {
      assert.deepEqual([answer.status, answer.body.code], [409, "NOT_APPLIED"]);
      assert.match(answer.body.message!, /pull_request_creation_policy is all/);
      assert.match(answer.body.message!, /delete_branch_on_merge is true/);
    }
  });

  it("fails apply naming merge methods GitHub did not change", async () => {
    const w = installationObject();
    w.github.settings = { ...driftedSettings };
    w.github.ignoredWrites = ["allow_squash_merge", "allow_merge_commit"];
    const plan = await w.init("plan");
    const apply = await w.init("apply", { hash: plan.body.hash });
    assert.deepEqual([apply.status, apply.body.code], [409, "NOT_APPLIED"]);
    assert.match(apply.body.message!, /merge methods are merge, squash, rebase/);
    const done = Object.fromEntries(
      (apply.body.steps as { id: string; done: boolean }[]).map((s) => [s.id, s.done]),
    );
    assert.equal(done[settingIds[0]], true);
    assert.equal(done[settingIds[1]], true);
    assert.equal(done[settingIds[2]], false);
  });

  it("does not fail apply for a field the write's answer leaves out", async () => {
    const w = installationObject();
    w.github.settings = { ...driftedSettings };
    w.github.omittedInAnswer = ["delete_branch_on_merge"];
    const { apply } = await w.run();
    assert.equal(apply.body.state, "applied");
    const read = await w.init("readback");
    assert.equal(read.body.deleteBranchOnMerge, false);
  });

  it("writes a delete_branch_on_merge GitHub does not report", async () => {
    const w = installationObject();
    w.github.settings = {
      pull_request_creation_policy: "collaborators_only",
      allow_rebase_merge: true,
      allow_squash_merge: false,
      allow_merge_commit: false,
    };
    const { plan, apply } = await w.run();
    assert.deepEqual(changing(plan.body.steps), [settingIds[1]]);
    assert.equal(apply.body.state, "applied");
    delete w.github.settings.delete_branch_on_merge;
    const read = await w.init("readback");
    assert.match(read.body.message!, /GitHub does not report delete_branch_on_merge/);
    assert.equal(read.body.deleteBranchOnMerge, "not reported by GitHub");
  });

  it("reads back both fields GitHub accepted but did not apply", async () => {
    const w = unprotected();
    await w.run();
    w.github.settings.pull_request_creation_policy = "all";
    w.github.settings.delete_branch_on_merge = true;
    const read = await w.init("readback");
    assert.match(read.body.message!, /pull_request_creation_policy is all/);
    assert.match(read.body.message!, /delete_branch_on_merge is true/);
  });

  it("plans and says nothing of settings for a user who is not an admin", async () => {
    const w = unprotected();
    w.github.admin = false;
    w.github.administration = "read";
    const { plan } = await w.run();
    assert.deepEqual(protection(plan.body.steps), []);
    assert.equal(plan.body.notes!.length, 1);
    const read = await w.init("readback");
    assert.equal(read.body.visibility, "public");
    assert.equal(read.body.ruleset, undefined);
    assert.equal(read.body.manual, undefined);
    assert.deepEqual(protectionWrites(w), []);
  });

  it("needs the installation to have accepted Administration write", async () => {
    for (const change of [
      (github: FakeGitHub) => github.rulesets.clear(),
      (github: FakeGitHub) => (github.settings.delete_branch_on_merge = true),
    ]) {
      const w = installationObject();
      w.github.administration = "read";
      change(w.github);
      const plan = await w.init("plan");
      assert.deepEqual([plan.status, plan.body.code], [403, "SCOPE_MISSING"]);
      assert.match(plan.body.message!, /Administration write.*github\.com\/settings\/x/);
      assert.deepEqual(w.github.writes(), []);
    }
    const held = installationObject();
    held.github.administration = "read";
    assert.equal((await held.init("plan")).body.state, "planned");
  });

  it("keeps the hash when checks are added meanwhile", async () => {
    const w = unprotected();
    const plan = await w.init("plan");
    w.github.rulesets.set(3, {
      ...fullRuleset(),
      source_type: "Organization",
      rules: [{
        type: "required_status_checks",
        parameters: { required_status_checks: [{ context: "CI" }] },
      }],
    });
    const apply = await w.init("apply", { hash: plan.body.hash });
    assert.equal(apply.body.state, "applied");
  });

  it("writes only the ruleset after running out between the two", async () => {
    const w = unprotected();
    w.github.labels = ["request", "scope", "shaped", "delivered", "pause", "pending"];
    // A registered repository, so that no offline limit read takes room.
    await w.run();
    w.github.unprotected();
    const plan = await w.init("plan");
    w.github.calls = [];
    await w.init("apply", { hash: "0".repeat(64) });
    const reads = w.github.calls.length;
    w.github.calls = [];
    const first = await w.init("apply",
      { hash: plan.body.hash, used: String(50 - reads - 1) });
    assert.equal(first.body.state, "partial");
    assert.deepEqual(first.body.steps!.filter((step) => step.done).map(({ id }) => id),
      settingIds);
    w.github.calls = [];
    const second = await w.init("apply", { hash: plan.body.hash });
    assert.equal(second.body.state, "applied");
    assert.deepEqual(protectionWrites(w), [settingsPath, createPath]);
  });
});

describe("the ruleset helpers", () => {
  const nothing = summarize([]);

  it("adds checks to the rule there is, or as a new one", () => {
    const wanted = [{ context: "CI", integration_id: 1 }, { context: "lint" }];
    const have = summarize([{
      type: "required_status_checks",
      parameters: { required_status_checks: [{ context: "CI" }, {}] },
    }]);
    assert.deepEqual(have.contexts, ["CI"]);
    const missing = missingOf(have, wanted);
    assert.deepEqual(missing.checks, [{ context: "lint" }]);
    assert.equal(nothingMissing(missing), false);
    const [kept] = complete([{
      type: "required_status_checks",
      parameters: { strict: true, required_status_checks: [{ context: "CI" }] },
    }], { ...missingOf(nothing, wanted), pullRequest: false, noForce: false,
      deletion: false });
    assert.deepEqual(kept.parameters,
      { strict: true, required_status_checks: [{ context: "CI" }, { context: "lint" }] });
    const made = complete([], missingOf(nothing, wanted))
      .find((rule) => rule.type === "required_status_checks")!;
    assert.deepEqual(made.parameters, {
      strict_required_status_checks_policy: false,
      do_not_enforce_on_create: false,
      required_status_checks: wanted,
    });
  });

  it("adds only the pull request setting that is missing", () => {
    const rules = [{
      type: "pull_request",
      parameters: { required_review_thread_resolution: true },
    }];
    const have = summarize([...rules, { type: "required_status_checks" }]);
    assert.deepEqual(have.contexts, []);
    const [rule] = complete(rules, missingOf(have, []));
    assert.deepEqual(rule.parameters, {
      required_review_thread_resolution: true,
      dismiss_stale_reviews_on_push: true,
    });
  });

  it("refuses a ruleset it could not write back whole", () => {
    const missing = missingOf(nothing, []);
    const whole = fullRuleset();
    assert.match(completedRuleset({ ...whole, rules: {} }, missing) as string,
      /not a list/);
    const unread = { ...whole, rules: [{ type: "required_status_checks" }] };
    assert.match(completedRuleset(unread, missing) as string, /checks of its/);
    const bare = { ...whole, conditions: null };
    assert.equal("conditions" in (completedRuleset(bare, missing) as object), false);
  });
});

describe("the setting readings", () => {
  it("lists the merge methods and visibility GitHub reports", () => {
    const none = settingsOf({
      allow_merge_commit: false, allow_squash_merge: false, allow_rebase_merge: false,
      visibility: "internal",
    });
    assert.equal(settingSteps(none)[2].current, "none");
    assert.equal(none.visibility, "internal");
    assert.deepEqual(allowedMerges(none), []);
  });
});

describe("a failed GitHub call", () => {
  it("carries what GitHub said", async () => {
    for (const [body, message] of [
      [{ message: "No" }, "No"],
      [{}, "GitHub answered 403"],
    ] as const) {
      const deps = {
        fetch: () => Promise.resolve(Response.json(body, { status: 403 })),
        wait: () => Promise.resolve(),
        now: () => 0,
      };
      await assert.rejects(
        call(deps, { method: "GET", path: "/x", auth: "t" }),
        (error: CallFailed) => error.status === 403 && error.message === message);
    }
  });
});
