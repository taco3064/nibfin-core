import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  fakeToken,
  paged,
  failure,
  rejection,
  verifyAfterMerge,
} from "../github/fake-github.test.ts";
import { checkRun, issue as issueJson } from "../github/fixtures.test.ts";
import {
  freshReads,
  guardIssue,
  IssueClosedError,
  upsertMarkedComment,
} from "../github/index.ts";
import { StageError } from "./errors.ts";
import { failedActionsCheck, failedCd } from "./fake-delivery.test.ts";
import {
  inventoryIssue,
  openPull,
  type RepairWorld,
  repairWorld,
  stopIssue,
} from "./fake-repair.test.ts";
import {
  type AgentStep,
  agentResult,
  type FakeIssue,
  fakeIssue,
  routeIssue,
  unlabel,
  closedAfterWrite,
} from "./fake-job.test.ts";
import { requestPerson } from "./pending.ts";
import { readRepairNeed, runRepair, systemClock } from "./repair.ts";
import { bugReportUrl, runRepairStage, smallAmendments } from "./repair-agent.ts";
import { formatRepairRecord, parseRepairRecord } from "./repair-record.ts";

const issue = { owner: "acme", repo: "app", number: 1 };
const blocked = () => new StageError("STAGE_BLOCKED", "Shape is blocked");

const base = {
  summary: "The cause, and what happens next.",
  evidence: ["log line 3 of job verify", "Inferred: an unrelated race"],
};

/** Hands the current stop to the agent as the route does: the `agent` record. */
async function handOff(world: RepairWorld) {
  const { client } = world.issues.github;
  freshReads(client);
  const need = await readRepairNeed(client, issue);
  const dispatcher = {
    plan: () => ({ kind: "ready" as const, assignee: 5 }),
    dispatch: () => Promise.resolve(),
  };
  assert.equal(
    await runRepair(client, issue, need!, systemClock, () => {}, dispatcher),
    "agent",
  );
  freshReads(client);
}

/** A world stopped on `error` with the agent record, and one scripted agent run. */
async function stoppedWorld(steps: AgentStep[], error: unknown = blocked()) {
  const world = await repairWorld(steps);
  await stopIssue(world, error);
  await handOff(world);
  return world;
}

function run(world: RepairWorld) {
  return runRepairStage(world.context, world.issues.github.client, world.repairDeps);
}

function record(world: RepairWorld) {
  const [comment] = world.issues.marked("repair");
  return { body: comment.body, state: parseRepairRecord(comment.body)! };
}

function writes(world: RepairWorld) {
  return world.issues.github.writes().map((call) => `${call.method} ${call.path}`);
}

describe("runRepairStage", () => {
  it("gives the agent Core's evidence, redacted; reruns failed CI (C)", async () => {
    const world = await stoppedWorld([
      agentResult({ ...base, class: "C", outcome: "RERUN" }),
    ]);
    const sha = openPull(world, [failedActionsCheck(55, "verify")]);
    world.issues.github.routes.set("GET /repos/acme/app/actions/jobs/55/logs", {
      data: "verify failed in another package\n",
    });
    const dependency = fakeIssue({ number: 8, state: "closed" });
    world.issues.blockers.push(dependency);
    routeIssue(world.issues.github, dependency, []);
    world.openIssues.push(
      inventoryIssue(9, "Other work"),
      inventoryIssue(10, "Later work", ["https://github.com/acme/app/issues/9"]),
    );
    world.issues.github.routes.set("POST /repos/acme/app/actions/jobs/55/rerun", {
      status: 201,
    });
    const before = world.issues.github.writes().length;
    assert.equal(await run(world), 0);
    const [agentRun] = world.agent.runs;
    const { prompt } = agentRun;
    assert.ok(prompt.startsWith("SKILL TEXT OF repair"));
    assert.deepEqual(world.agent.skillReads, ["repair", "scope"]);
    assert.ok(!prompt.includes(fakeToken));
    for (const part of [
      "## Issue",
      "URL: https://github.com/acme/app/issues/1",
      "Labels: scope, pending",
      "Assignees: taco",
      "Blocked by: https://github.com/acme/app/issues/8 (closed)",
      "Code: `STAGE_BLOCKED`",
      "Run: job 800",
      `Head: \`${sha}\` (nibfin/issue-1)`,
      "- verify: failed (https://github.com/acme/app/runs/55)",
      "- src/widget.ts",
      "### Failed check verify",
      "verify failed in another package",
      "status=repairing action=agent",
      "- #9 https://github.com/acme/app/issues/9: Other work [labels: scope; " +
        "Blocked by: none]",
      "- #10 https://github.com/acme/app/issues/10: Later work [labels: scope; " +
        "Blocked by: https://github.com/acme/app/issues/9]",
      "## Product authority",
      "## Small amendments (scope skill)\n\nSKILL TEXT OF scope",
      "acme/app (the Issue repository): public",
    ]) {
      assert.ok(prompt.includes(part), part);
    }
    assert.ok(!prompt.includes("Hidden body"));
    assert.ok(
      prompt.includes(
        "This cause had 0 automatic step(s) (Proposal R4.42, R4.47): Amend is " +
          "accepted; Rerun is accepted 3 more time(s).",
      ),
    );
    const { body, state } = record(world);
    assert.equal(state.status, "repairing");
    assert.equal(state.action, "rerun");
    assert.deepEqual(state.handled, ["STAGE_BLOCKED"]);
    assert.match(body, /- Category: C, unrelated flaky test\n/);
    assert.match(body, /- Reason: The cause, and what happens next\.\n/);
    assert.match(
      body,
      /\n {2}- log line 3 of job verify\n {2}- Inferred: an unrelated race\n/,
    );
    assert.ok(
      body.includes(
        "- Done: Re-ran the failed jobs of [`verify`]" +
          "(https://github.com/acme/app/runs/55) (automatic rerun 1 of 3). " +
          "`pending` stays",
      ),
      body,
    );
    // The request goes first: the record counts it only once GitHub accepted it.
    const after = writes(world).slice(before);
    assert.equal(after.length, 2);
    assert.equal(after[0], "POST /repos/acme/app/actions/jobs/55/rerun");
    assert.match(after[1], /^PATCH \/repos\/acme\/app\/issues\/comments\/\d+$/);
    assert.ok(world.issues.main.labels.includes("pending"));
    assert.equal(world.reroutes, 0);
  });

  it("re-dispatches a rerun-fixable stop and removes pending (class B)", async () => {
    const world = await stoppedWorld([
      agentResult({ ...base, class: "B", outcome: "RERUN" }),
    ]);
    assert.equal(await run(world), 0);
    const { state, body } = record(world);
    assert.equal(state.action, "retry");
    assert.deepEqual(state.handled, ["STAGE_BLOCKED"]);
    assert.match(body, /- Category: B, Nibfin flow error\n/);
    assert.ok(!world.issues.main.labels.includes("pending"));
    assert.equal(world.reroutes, 1);
  });

  for (const kind of ["A", "B"]) {
    it(`reruns failed PR checks for class ${kind}`, async () => {
      const world = await stoppedWorld([
        agentResult({ ...base, class: kind, outcome: "RERUN" }),
      ]);
      openPull(world, [failedActionsCheck(55, "verify")]);
      const { routes } = world.issues.github;
      routes.set("GET /repos/acme/app/actions/jobs/55/logs", { data: "failed\n" });
      routes.set("POST /repos/acme/app/actions/jobs/55/rerun", { status: 201 });
      assert.equal(await run(world), 0);
      assert.equal(record(world).state.action, "rerun");
      assert.ok(writes(world).includes("POST /repos/acme/app/actions/jobs/55/rerun"));
      assert.ok(world.issues.main.labels.includes("pending"));
      assert.equal(world.reroutes, 0);
    });
  }

  it("names a rerun check that has no URL without a link", async () => {
    const world = await stoppedWorld([
      agentResult({ ...base, class: "A", outcome: "RERUN" }),
    ]);
    openPull(world, [{ ...failedActionsCheck(55, "verify"), html_url: null }]);
    const { routes } = world.issues.github;
    routes.set("GET /repos/acme/app/actions/jobs/55/logs", { data: "failed\n" });
    routes.set("POST /repos/acme/app/actions/jobs/55/rerun", { status: 201 });
    assert.equal(await run(world), 0);
    const { state, body } = record(world);
    assert.equal(state.action, "rerun");
    assert.ok(writes(world).includes("POST /repos/acme/app/actions/jobs/55/rerun"));
    assert.ok(
      body.includes(
        "- Done: Re-ran the failed jobs of `verify` (automatic rerun 1 of 3).",
      ),
      body,
    );
    assert.ok(world.issues.main.labels.includes("pending"));
    assert.equal(world.reroutes, 0);
  });

  const cdRerun = "POST /repos/acme/app/actions/runs/2/rerun-failed-jobs";

  it("reruns the failed CD run of the merged pull request (class A)", async () => {
    const world = await stoppedWorld([
      agentResult({ ...base, class: "A", outcome: "RERUN" }),
    ]);
    failedCd(world);
    world.issues.github.routes.set(cdRerun, { status: 201 });
    const before = world.issues.github.writes().length;
    assert.equal(await run(world), 0);
    const { state, body } = record(world);
    assert.equal(state.status, "repairing");
    assert.equal(state.action, "rerun");
    assert.deepEqual(state.handled, ["STAGE_BLOCKED"]);
    assert.ok(
      body.includes(
        "- Done: Re-ran the failed jobs of [`CD`]" +
          "(https://github.com/acme/app/actions/runs/2) (automatic rerun 1 of 3).",
      ),
      body,
    );
    const after = writes(world).slice(before);
    assert.equal(after.length, 2);
    assert.equal(after[0], cdRerun);
    assert.match(after[1], /^PATCH \/repos\/acme\/app\/issues\/comments\/\d+$/);
    assert.ok(world.issues.main.labels.includes("pending"));
    assert.equal(world.reroutes, 0);
  });

  it("counts nothing when GitHub refuses a rerun (R4.50)", async () => {
    const world = await stoppedWorld([
      agentResult({ ...base, class: "A", outcome: "RERUN" }),
    ]);
    failedCd(world);
    world.issues.github.routes.set(cdRerun, failure(403));
    const error = await rejection(run(world));
    assert.equal((error as { code?: string }).code, "GITHUB_WRITE_REJECTED");
    const { state } = record(world);
    assert.equal(state.action, "agent");
    assert.deepEqual(state.handled, []);
    assert.ok(world.issues.main.labels.includes("pending"));
    assert.equal(world.reroutes, 0);
  });

  it("re-dispatches class C without a failed Actions check on the PR", async () => {
    const world = await stoppedWorld([
      agentResult({ ...base, class: "C", outcome: "RERUN" }),
    ]);
    openPull(world, [
      {
        ...checkRun(56, "verify", { conclusion: "failure", slug: "circleci" }),
        html_url: null,
      },
    ]);
    assert.equal(await run(world), 0);
    assert.equal(record(world).state.action, "retry");
    assert.equal(world.reroutes, 1);
    assert.ok(!writes(world).some((call) => call.endsWith("/rerun")));
    assert.ok(world.agent.runs[0].prompt.includes("- verify: failed (no URL)"));
  });

  it("uses NONE as the handled key of a stop without a code", async () => {
    const world = await stoppedWorld(
      [agentResult({ ...base, class: "C", outcome: "RERUN" })],
      new Error("no code"),
    );
    assert.equal(await run(world), 0);
    assert.deepEqual(record(world).state.handled, ["NONE"]);
    assert.ok(world.agent.runs[0].prompt.includes("Code: `none`"));
  });

  it("amends the Issue, then records it, then removes pending (class D)", async () => {
    const blocker: FakeIssue = fakeIssue({ number: 9, title: "Owner of X" });
    const world = await stoppedWorld([
      agentResult({
        ...base,
        class: "D",
        outcome: "AMEND",
        body: "The widget must exist in `src/widget.ts`.",
        blockedBy: ["https://github.com/acme/app/issues/9"],
        changeSummary: "Corrected the path, proven by the code.",
      }),
    ]);
    routeBlocker(world, blocker);
    assert.equal(await run(world), 0);
    assert.equal(world.issues.main.body, "The widget must exist in `src/widget.ts`.");
    assert.deepEqual(
      world.issues.blockers.map((item) => item.number),
      [9],
    );
    const { state, body } = record(world);
    assert.equal(state.action, "amend");
    assert.deepEqual(state.handled, ["STAGE_BLOCKED"]);
    assert.ok(
      body.includes(
        "- Done: Amended the Issue body: Corrected the path, proven by the code. " +
          "Added Blocked by https://github.com/acme/app/issues/9. Nibfin removes " +
          "`pending` and the Issue continues.\n",
      ),
    );
    // R4.44: the Issue change, then the record of what changed, then `pending`.
    const order = writes(world).slice(-4);
    assert.deepEqual(order.slice(0, 2), [
      "PATCH /repos/acme/app/issues/1",
      "POST /repos/acme/app/issues/1/dependencies/blocked_by",
    ]);
    assert.match(order[2], /^PATCH \/repos\/acme\/app\/issues\/comments\/\d+$/);
    assert.equal(order[3], "DELETE /repos/acme/app/issues/1/labels/pending");
    assert.ok(!world.issues.main.labels.includes("pending"));
    assert.equal(world.reroutes, 1);
  });

  it("only adds Blocked by when the body is null", async () => {
    const blocker: FakeIssue = fakeIssue({ number: 9 });
    const world = await stoppedWorld([
      agentResult({
        ...base,
        class: "D",
        outcome: "AMEND",
        body: null,
        blockedBy: ["https://github.com/acme/app/issues/9"],
        changeSummary: "Added the missing edge.",
      }),
    ]);
    routeBlocker(world, blocker);
    assert.equal(await run(world), 0);
    assert.ok(!writes(world).includes("PATCH /repos/acme/app/issues/1"));
    assert.equal(world.issues.main.body, "The widget must exist.");
    assert.equal(world.issues.blockers.length, 1);
    assert.match(
      record(world).body,
      /- Done: Added Blocked by https:\/\/github\.com\/acme\/app\/issues\/9\. Nibfin /,
    );
  });

  it("says a Blocked by that was already present was not added", async () => {
    const blocker: FakeIssue = fakeIssue({ number: 9 });
    const world = await stoppedWorld([
      agentResult({
        ...base,
        class: "D",
        outcome: "AMEND",
        body: "Amended.",
        blockedBy: ["https://github.com/acme/app/issues/9"],
        changeSummary: "Fix the path.",
      }),
    ]);
    routeBlocker(world, blocker);
    world.issues.blockers.push(blocker);
    assert.equal(await run(world), 0);
    assert.ok(!writes(world).some((call) => call.endsWith("/dependencies/blocked_by")));
    const { body } = record(world);
    assert.match(
      body,
      new RegExp(
        "- Done: Amended the Issue body: Fix the path\\. Blocked by " +
          "https://github\\.com/acme/app/issues/9 was already present\\. Nibfin removes",
      ),
    );
    assert.doesNotMatch(body, /Added Blocked by/);
    assert.ok(!world.issues.main.labels.includes("pending"));
  });

  it("does not edit an unchanged body", async () => {
    const world = await stoppedWorld([
      agentResult({
        ...base,
        class: "D",
        outcome: "AMEND",
        body: "The widget must exist.",
        changeSummary: "Nothing to change after all.",
      }),
    ]);
    assert.equal(await run(world), 0);
    assert.ok(!writes(world).includes("PATCH /repos/acme/app/issues/1"));
    assert.ok(!world.issues.main.labels.includes("pending"));
    const { body } = record(world);
    assert.match(
      body,
      new RegExp(
        "- Done: Nothing was changed; the Issue body and Blocked by already " +
          "matched the proposal \\(Nothing to change after all\\.\\)\\. Nibfin removes",
      ),
    );
    assert.doesNotMatch(body, /Amended|Added Blocked by/);
  });

  it("writes numbered options and keeps pending for a decision (class E)", async () => {
    const world = await stoppedWorld([
      agentResult({
        ...base,
        class: "E",
        outcome: "DECIDE",
        options: [
          {
            title: "Keep the limit",
            consequence: "Large files stay unsupported.",
            issueChange: "Out of scope gains large files.",
            recommended: false,
          },
          {
            title: "Raise the limit",
            consequence: "Large files work; slower. Recommended: it meets the outcome.",
            issueChange: "Outcome names the new limit.\n\nTests cover it.",
            recommended: true,
          },
        ],
      }),
    ]);
    assert.equal(await run(world), 0);
    const { state, body } = record(world);
    assert.equal(state.status, "waiting-for-choice");
    assert.equal(state.action, "options");
    assert.deepEqual(state.handled, []);
    assert.match(body, /- Category: E, product decision\n/);
    assert.match(body, /Reply with an option number or in your own words/);
    assert.ok(
      body.endsWith(
        [
          "### Options",
          "",
          "1. **Keep the limit**",
          "   Large files stay unsupported.",
          "   Issue change: Out of scope gains large files.",
          "2. **Raise the limit** (recommended)",
          "   Large files work; slower. Recommended: it meets the outcome.",
          "   Issue change: Outcome names the new limit.",
          "",
          "   Tests cover it.",
        ].join("\n"),
      ),
    );
    assert.ok(world.issues.main.labels.includes("pending"));
    assert.equal(world.reroutes, 0);
  });

  it("writes follow-up steps and a bug report for a Nibfin defect (B)", async () => {
    const world = await stoppedWorld([
      agentResult({
        ...base,
        class: "B",
        outcome: "FOLLOW_UP",
        steps: [
          {
            text: "Read the run log.",
            link: "https://github.com/acme/app/actions/runs/800",
          },
          { text: "Resolve the conflict by hand.", command: "git rebase origin/main" },
          {
            text: "Remove pending.",
            link: "https://github.com/acme/app/issues/1",
            command: "gh issue edit 1 --remove-label pending",
          },
        ],
        bugReport: { title: "Parse fails", body: `What happened.\n\ntoken ${fakeToken}` },
      }),
    ]);
    assert.equal(await run(world), 0);
    const { state, body } = record(world);
    assert.equal(state.status, "needs-person");
    assert.equal(state.action, "advice");
    assert.match(
      body,
      /- Advice: Follow the steps below, and file the bug report below them\./,
    );
    assert.ok(
      body.includes(
        "1. Read the run log.\n   Link: https://github.com/acme/app/actions/runs/800",
      ),
    );
    assert.ok(
      body.includes(
        "2. Resolve the conflict by hand.\n   ```sh\n   git rebase origin/main\n   ```",
      ),
    );
    assert.ok(body.includes(`File it at ${bugReportUrl} with this title and body.`));
    assert.ok(body.includes("Title: Parse fails"));
    assert.ok(body.includes("```markdown\nWhat happened.\n\ntoken ***\n```"));
    assert.ok(!body.includes(fakeToken));
    assert.ok(world.issues.main.labels.includes("pending"));
  });

  it("writes follow-up steps without a bug report for an operation (F)", async () => {
    const world = await stoppedWorld([
      agentResult({
        ...base,
        class: "F",
        outcome: "FOLLOW_UP",
        steps: [
          { text: "Set NIBFIN_PROVIDER on <Nibfin host>.", command: "nibfin doctor" },
        ],
      }),
    ]);
    assert.equal(await run(world), 0);
    const { body } = record(world);
    assert.match(body, /- Category: F, operation or manual action\n/);
    assert.match(body, /- Advice: Follow the steps below\.\n/);
    assert.ok(!body.includes("Bug report"));
  });

  it("rejects Rerun for a cause that used its 3 reruns (R4.42)", async () => {
    const rerun = agentResult({ ...base, class: "A", outcome: "RERUN" });
    const world = await repairWorld([rerun, rerun]);
    await useReruns(world);
    const error = await rejection(run(world));
    assert.ok(error instanceof StageError);
    assert.equal(error.code, "STAGE_RESULT_INVALID");
    assert.match(error.message, /used its 3 automatic reruns/);
    const { prompt } = world.agent.runs[0];
    assert.ok(
      prompt.includes(
        "This cause had 3 automatic step(s) (Proposal R4.42, R4.47): Amend is not " +
          "accepted; Rerun is no longer accepted.",
      ),
    );
    assert.equal(record(world).state.action, "agent");
  });

  it("reruns again after one step and counts it", async () => {
    const world = await repairWorld([
      agentResult({ ...base, class: "A", outcome: "RERUN" }),
    ]);
    await useReruns(world, 1);
    assert.equal(await run(world), 0);
    const { state, body } = record(world);
    assert.deepEqual(state.handled, ["STAGE_GIT_FAILED", "STAGE_GIT_FAILED"]);
    assert.ok(body.includes("(automatic rerun 2 of 3)"));
    assert.ok(
      world.agent.runs[0].prompt.includes(
        "Amend is not accepted; Rerun is accepted 2 more time(s).",
      ),
    );
    assert.equal(world.reroutes, 1);
  });

  it("reads no workflow run for the run a pending comment names", async () => {
    const world = await repairWorld([
      agentResult({ ...base, class: "A", outcome: "RERUN" }),
    ]);
    const url = "https://github.com/other/place/actions/runs/800";
    await requestPerson(world.issues.github.client, issue, blocked(), url);
    await handOff(world);
    assert.equal(await run(world), 0);
    const { prompt } = world.agent.runs[0];
    assert.ok(prompt.includes(`Run: ${url}`));
    assert.ok(!prompt.includes("## Failed run"));
    assert.ok(prompt.includes("The Issue has no open pull request."));
    assert.ok(
      !world.issues.github.calls.some((call) => call.path.startsWith("/repos/other")),
    );
  });

  it("describes an Issue without body, run, checks, files or other Issues", async () => {
    const world = await repairWorld([
      agentResult({ ...base, class: "A", outcome: "RERUN" }),
    ]);
    world.issues.main.body = "";
    world.openIssues = [];
    await requestPerson(world.issues.github.client, issue, blocked(), undefined);
    await handOff(world);
    openPull(world, []);
    world.required = [];
    world.issues.github.routes.set("GET /repos/acme/app/pulls/7/files", paged([]));
    assert.equal(await run(world), 0);
    const { prompt } = world.agent.runs[0];
    for (const part of [
      "(no description)",
      "Run: unknown",
      "Checks on the head:\n\nNone reported.",
      "Changed files:\n\nNone.",
      "## Open Issues of acme/app\n\nNone.",
    ]) {
      assert.ok(prompt.includes(part), part);
    }
  });

  it("says CI is not read under after-merge verification", async () => {
    const world = await repairWorld([
      agentResult({ ...base, class: "A", outcome: "RERUN" }),
    ]);
    verifyAfterMerge(world.issues.github);
    await requestPerson(world.issues.github.client, issue, blocked(), undefined);
    await handOff(world);
    openPull(world, []);
    world.issues.github.routes.set("GET /repos/acme/app/pulls/7/files", paged([]));
    assert.equal(await run(world), 0);
    const { prompt } = world.agent.runs[0];
    const note = "Checks: not read; the repository uses after-merge verification.";
    assert.ok(prompt.includes(note));
    assert.ok(!prompt.includes("Required checks:"));
  });

  it("does nothing without an agent record for the current stop", async () => {
    const world = await repairWorld();
    await stopIssue(world, blocked());
    assert.equal(await run(world), 0);
    assert.deepEqual(world.agent.runs, []);
    assert.deepEqual(world.issues.marked("repair"), []);
    assert.match(
      world.agent.logs.at(-1)!,
      /no repair agent record covers the current stop/,
    );
  });

  for (const [name, change, what] of [
    ["paused", (main: FakeIssue) => void main.labels.push("pause"), "`pause` was added"],
    ["closed", (main: FakeIssue) => void (main.state = "closed"), "the Issue was closed"],
    [
      "unscoped",
      (main: FakeIssue) => void main.labels.splice(main.labels.indexOf("scope"), 1),
      "the Issue lost its `scope` label",
    ],
  ] as const) {
    it(`writes needs-person, runs no agent when ${name} before it starts`, async () => {
      const world = await stoppedWorld([]);
      change(world.issues.main);
      assert.equal(await run(world), 0);
      assert.deepEqual(world.agent.runs, []);
      const { state, body } = record(world);
      assert.equal(state.status, "needs-person");
      assert.equal(state.action, "advice");
      assert.ok(
        body.includes(`- Done: Nothing; ${what} before the repair agent started`),
      );
      assert.match(body, /then remove `pending` to run again\./);
      // A later route has nothing to do for that stop.
      freshReads(world.issues.github.client);
      assert.equal(await readRepairNeed(world.issues.github.client, issue), null);
    });

    it(`writes needs-person, applies nothing when ${name} while it works`, async () => {
      const world = await stoppedWorld([
        () => {
          change(world.issues.main);
          return agentResult({ ...base, class: "B", outcome: "RERUN" });
        },
      ]);
      assert.equal(await run(world), 0);
      const { state, body } = record(world);
      assert.equal(state.status, "needs-person");
      assert.deepEqual(state.handled, []);
      assert.ok(
        body.includes(`while the repair agent worked, so its result was not applied`),
      );
      assert.match(body, /The repair agent proposed to rerun the failed step\./);
      assert.ok(world.issues.main.labels.includes("pending"));
      assert.equal(world.reroutes, 0);
    });
  }

  it("names each proposal in one line when it was not applied", async () => {
    const results = [
      { class: "D", outcome: "AMEND", body: "New", changeSummary: "Fix the path." },
      {
        class: "E",
        outcome: "DECIDE",
        options: [
          { title: "One", consequence: "c", issueChange: "i", recommended: true },
          { title: "Two", consequence: "c", issueChange: "i", recommended: false },
        ],
      },
      { class: "F", outcome: "FOLLOW_UP", steps: [{ text: "Do\nit.", command: "x" }] },
    ];
    const expected = [
      "proposed to amend the Issue: Fix the path.",
      "proposed to choose between: One; Two.",
      "proposed to follow up: Do it.",
    ];
    for (const [index, result] of results.entries()) {
      const world = await stoppedWorld([
        () => {
          world.issues.main.labels.push("pause");
          return agentResult({ ...base, ...result });
        },
      ]);
      assert.equal(await run(world), 0);
      assert.ok(record(world).body.includes(expected[index]), expected[index]);
    }
  });

  it("writes nothing when pending was removed while it works", async () => {
    const world = await stoppedWorld([
      () => {
        const { main } = world.issues;
        main.labels.splice(main.labels.indexOf("pending"), 1);
        unlabel(main, "pending");
        return agentResult({ ...base, class: "B", outcome: "RERUN" });
      },
    ]);
    const before = world.issues.github.writes().length;
    assert.equal(await run(world), 0);
    assert.equal(world.issues.github.writes().length, before);
    assert.match(
      world.agent.logs.at(-1)!,
      /the stop changed while the repair agent worked/,
    );
  });

  it("writes nothing when a new stop came while it works", async () => {
    let before = 0;
    const world = await stoppedWorld([
      async () => {
        await stopIssue(world, new StageError("STAGE_GIT_FAILED", "new"), 802);
        before = world.issues.github.writes().length;
        return agentResult({ ...base, class: "B", outcome: "RERUN" });
      },
    ]);
    assert.equal(await run(world), 0);
    assert.equal(world.issues.github.writes().length, before);
  });

  it("does not amend a body that changed while it works", async () => {
    const world = await stoppedWorld([
      () => {
        world.issues.main.body = "Edited by a person.";
        return agentResult({
          ...base,
          class: "D",
          outcome: "AMEND",
          body: "Amended.",
          changeSummary: "Fix the path.",
        });
      },
    ]);
    assert.equal(await run(world), 0);
    assert.equal(world.issues.main.body, "Edited by a person.");
    const { state, body } = record(world);
    assert.equal(state.status, "needs-person");
    assert.match(
      body,
      /- Done: Nothing; the Issue body changed while the repair agent worked\./,
    );
    assert.match(
      body,
      /The repair agent proposed: Fix the path\. Check whether it is still needed/,
    );
    assert.ok(world.issues.main.labels.includes("pending"));
  });

  it("fails unconfirmed when the amended body does not read back", async () => {
    const world = await stoppedWorld([
      agentResult({
        ...base,
        class: "D",
        outcome: "AMEND",
        body: "Amended.",
        changeSummary: "Fix the path.",
      }),
    ]);
    world.issues.github.routes.set("PATCH /repos/acme/app/issues/1", { data: {} });
    const error = await rejection(run(world));
    assert.equal((error as { code?: string }).code, "GITHUB_WRITE_UNCONFIRMED");
    assertNoClaimedChange(world);
  });

  it("fails unconfirmed when a Blocked by does not read back", async () => {
    const blocker: FakeIssue = fakeIssue({ number: 9 });
    const world = await stoppedWorld([
      agentResult({
        ...base,
        class: "D",
        outcome: "AMEND",
        body: null,
        blockedBy: ["https://github.com/acme/app/issues/9"],
        changeSummary: "Add the edge.",
      }),
    ]);
    routeBlocker(world, blocker);
    world.issues.github.routes.set(
      "POST /repos/acme/app/issues/1/dependencies/blocked_by",
      { status: 201, data: {} },
    );
    const error = await rejection(run(world));
    assert.equal((error as { code?: string }).code, "GITHUB_WRITE_UNCONFIRMED");
    assertNoClaimedChange(world);
  });
});

describe("smallAmendments", () => {
  it("takes the section up to the next heading of its level or above", () => {
    const skill = [
      "# Scope",
      "### Small amendments",
      "",
      "One of:",
      "#### Detail",
      "kept",
      "## Audit",
      "dropped",
    ].join("\n");
    assert.equal(
      smallAmendments(skill),
      "### Small amendments\n\nOne of:\n#### Detail\nkept",
    );
    assert.equal(
      smallAmendments("### Small amendments\nAll."),
      "### Small amendments\nAll.",
    );
    assert.equal(smallAmendments("No such section."), "No such section.");
  });
});

/**
 * Stops the Issue on `STAGE_GIT_FAILED`, has the code rerun it `steps` times, then
 * stops it once more and hands that stop to the agent.
 */
async function useReruns(world: RepairWorld, steps = 3) {
  const git = new StageError("STAGE_GIT_FAILED", "git failed");
  const { client } = world.issues.github;
  for (let step = 0; step < steps; step += 1) {
    await stopIssue(world, git, 800 + step);
    freshReads(client);
    const need = await readRepairNeed(client, issue);
    await runRepair(client, issue, need!, systemClock, () => {}, unusedDispatcher);
  }
  await stopIssue(world, git, 800 + steps);
  if (steps < 3) {
    // Below the limit the code would retry the temporary stop itself, so the record
    // that hands it to the agent is written here.
    freshReads(client);
    const need = await readRepairNeed(client, issue);
    const { pending, record: previous } = need!;
    const state = {
      for: pending!.digest,
      status: "repairing",
      action: "agent",
      handled: previous!.handled,
    } as const;
    const text = { category: "c", reason: "r", evidence: "e", done: "d", advice: "a" };
    const body = formatRepairRecord(state, text);
    await upsertMarkedComment(client, issue, "repair", body);
    freshReads(client);
    return;
  }
  await handOff(world);
}

const unusedDispatcher = {
  plan: (): never => {
    throw new Error("not planned");
  },
  dispatch: () => Promise.reject(new Error("not dispatched")),
};

/**
 * After a failed amendment the record is still the earlier `agent` one, so it
 * claims no change, and `pending` stays: the route ends the stop (R4.5, R4.50).
 */
function assertNoClaimedChange(world: RepairWorld) {
  const { state, body } = record(world);
  assert.equal(state.status, "repairing");
  assert.equal(state.action, "agent");
  assert.match(body, /- Category: being classified\n/);
  assert.doesNotMatch(body, /Amended|Added Blocked by|Nothing was changed/);
  assert.ok(world.issues.main.labels.includes("pending"));
  assert.equal(world.reroutes, 0);
}

/** Routes acme/app#9 and the native Blocked by edge #1 ← #9. */
function routeBlocker(world: RepairWorld, blocker: FakeIssue) {
  const { github, blockers, main } = world.issues;
  routeIssue(github, blocker, []);
  github.routes.set("GET /repos/acme/app/issues/9", () => ({
    data: {
      ...issueJson(9, { totalBlocking: blockers.includes(blocker) ? 1 : 0 }),
      title: blocker.title,
      body: blocker.body,
    },
  }));
  github.routes.set("POST /repos/acme/app/issues/1/dependencies/blocked_by", () => {
    blockers.push(blocker);
    return { status: 201, data: {} };
  });
  github.routes.set("GET /repos/acme/app/issues/9/dependencies/blocking", (request) =>
    paged(
      blockers.includes(blocker)
        ? [issueJson(main.number, { labels: main.labels, assignees: main.assignees })]
        : [],
    )(request),
  );
}

describe("runRepairStage with the scripted provider", () => {
  async function scriptedWorld(body?: string) {
    const world = await stoppedWorld([]);
    world.context = { ...world.context, provider: "scripted" };
    if (body !== undefined) {
      world.issues.main.body = body;
    }
    return world;
  }

  it("reruns the stopped stage by default", async () => {
    const world = await scriptedWorld();
    assert.equal(await run(world), 0);
    assert.deepEqual(world.agent.runs, []);
    const { state, body } = record(world);
    assert.equal(state.action, "retry");
    assert.match(body, /- Category: A, external temporary problem\n/);
    assert.equal(world.reroutes, 1);
  });

  it("advises a follow-up by default once the cause used its reruns", async () => {
    const world = await repairWorld([]);
    world.context = { ...world.context, provider: "scripted" };
    await useReruns(world);
    assert.equal(await run(world), 0);
    const { state, body } = record(world);
    assert.equal(state.status, "needs-person");
    assert.match(body, /https:\/\/github\.com\/acme\/app\/issues\/1/);
    assert.equal(world.reroutes, 0);
  });

  it("writes scripted decision options", async () => {
    const options = [
      {
        title: "Keep",
        consequence: "Nothing changes.",
        issueChange: "None.",
        recommended: false,
      },
      {
        title: "Drop",
        consequence: "Less work, since X is gone.",
        issueChange: "Remove X.",
        recommended: true,
      },
    ];
    const result = { ...base, class: "E", outcome: "DECIDE", options };
    const script = JSON.stringify({ repair: { result } });
    const world = await scriptedWorld(`Body.\n\n\`\`\`nibfin-script\n${script}\n\`\`\``);
    assert.equal(await run(world), 0);
    const { state, body } = record(world);
    assert.equal(state.action, "options");
    assert.match(body, /Drop/);
    assert.ok(world.issues.main.labels.includes("pending"));
  });
});

describe("runRepairStage on an Issue closed while the agent works", () => {
  it("stops at its quiet end after a close that followed the last write", async () => {
    const world = await stoppedWorld([
      agentResult({ ...base, class: "B", outcome: "RERUN" }),
    ]);
    const { github, main } = world.issues;
    const inner = closedAfterWrite(github.client, main, /Token usage/);
    const client = await guardIssue(inner, issue);
    const before = record(world).body;
    const error = await rejection(
      runRepairStage(world.context, client, world.repairDeps),
    );
    assert.ok(error instanceof IssueClosedError);
    assert.equal(record(world).body, before);
  });

  it("writes no record and ends with ISSUE_CLOSED", async () => {
    const world: RepairWorld = await stoppedWorld([
      () => {
        world.issues.main.state = "closed";
        return agentResult({ ...base, class: "B", outcome: "RERUN" });
      },
    ]);
    const client = await guardIssue(world.issues.github.client, issue);
    const before = writes(world).length;
    const error = await rejection(
      runRepairStage(world.context, client, world.repairDeps),
    );
    assert.ok(error instanceof IssueClosedError);
    assert.equal(writes(world).length, before);
  });
});
