import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { AgentError } from "../agent/index.ts";
import { ConfigError } from "../config/errors.ts";
import { rejection } from "../github/fake-github.test.ts";
import { freshReads, GitHubError, upsertMarkedComment } from "../github/index.ts";
import { checkRun, workflowRun } from "../github/fixtures.test.ts";
import { StageError } from "./errors.ts";
import { deliveryWorld, failedCd } from "./fake-delivery.test.ts";
import { openPull } from "./fake-repair.test.ts";
import {
  type FakeIssues,
  fakeIssue,
  fakeIssues,
  seedComment,
  unlabel,
} from "./fake-job.test.ts";
import { parseChoice, readChoice } from "./choice.ts";
import { decide, permissions, writeOptionsRecord } from "./fake-choice.test.ts";
import { type CauseFacts, stopLine, temporarySentence } from "./cause-format.ts";
import {
  pendingBody,
  pendingCauseOf,
  pendingCommentKey,
  readRepairInput,
  requestPerson,
  upsertCauseComment,
} from "./pending.ts";
import {
  jobLimitMinutes,
  type RepairClock,
  type RepairDispatcher,
  type RepairDispatchPlan,
  readRepairNeed,
  runRepair,
  systemClock,
  readConfigInvalidRepair,
} from "./repair.ts";
import {
  formatRepairRecord,
  parseRepairRecord,
  pendingDigest,
  type RepairAction,
  recordApplies,
  scopeRequestCommentKey,
} from "./repair-record.ts";
import { configFileName } from "../config/file-name.ts";

const issue = { owner: "acme", repo: "app", number: 1 };
const url = "https://example.test/runs/900";
const start = Date.parse("2026-11-27T12:00:00Z");
const minute = 60_000;

/** A clock at `start` whose sleep moves it on and runs `during` first. */
function testClock(during?: () => void | Promise<void>) {
  const slept: number[] = [];
  let now = start;
  const clock: RepairClock = {
    now: () => now,
    sleep: async (ms) => {
      slept.push(ms);
      now += ms;
      await during?.();
    },
    jobStart: start,
  };
  return { clock, slept };
}

const gitFailed = (message = "git failed") => new StageError("STAGE_GIT_FAILED", message);
const usageLimit = (reset?: string) =>
  new AgentError(
    "AGENT_USAGE_LIMIT",
    "limit",
    reset === undefined ? {} : { usageLimitReset: reset },
  );

/** An Issue with `scope` that stopped on `error`: its `pending` comment and label. */
async function stopped(error: unknown, runId = 900): Promise<FakeIssues> {
  const issues = fakeIssues(fakeIssue({ labels: ["scope"] }));
  await stopAgain(issues, error, runId);
  return issues;
}

async function stopAgain(issues: FakeIssues, error: unknown, runId: number) {
  const run = `https://example.test/runs/${runId}`;
  await requestPerson(issues.github.client, issue, error, run);
}

function record(issues: FakeIssues) {
  const comments = issues.marked("repair");
  assert.equal(comments.length, 1);
  return { body: comments[0].body, state: parseRepairRecord(comments[0].body)! };
}

const log = () => {};

/** A repair dispatcher that records what the stage asked of it. */
function fakeDispatcher(plan: RepairDispatchPlan = { kind: "ready", assignee: 5 }) {
  const calls: string[] = [];
  const dispatcher: RepairDispatcher = {
    plan: () => {
      calls.push("plan");
      return plan;
    },
    dispatch: (assignee) => {
      calls.push(`dispatch ${assignee}`);
      return Promise.resolve();
    },
  };
  return { dispatcher, calls };
}

const noDispatch = fakeDispatcher().dispatcher;

async function repair(
  issues: FakeIssues,
  clock: RepairClock,
  dispatcher: RepairDispatcher = noDispatch,
) {
  const need = await readRepairNeed(issues.github.client, issue);
  assert.notEqual(need, null);
  return runRepair(issues.github.client, issue, need!, clock, log, dispatcher);
}

describe("readRepairNeed", () => {
  it("is new for the current pending comment without a record", async () => {
    const issues = await stopped(gitFailed());
    const need = await readRepairNeed(issues.github.client, issue);
    const [comment] = issues.marked("pending");
    assert.equal(need?.kind, "new");
    assert.equal(need?.record, null);
    assert.equal(need?.pending?.id, comment.id);
    assert.equal(need?.pending?.digest, pendingDigest(comment.body));
    assert.match(need?.pending?.url ?? "", /#issuecomment-/);
  });

  it("is new without a current pending comment", async () => {
    const issues = fakeIssues(fakeIssue({ labels: ["scope", "pending"] }));
    const need = await readRepairNeed(issues.github.client, issue);
    assert.deepEqual(need, { kind: "new", pending: null, record: null });
  });

  it("does not count a pending comment older than the last removal", async () => {
    const issues = await stopped(gitFailed());
    unlabel(issues.main, "pending");
    issues.main.events!.unshift({ event: "labeled", created_at: "2026-01-01T00:00:00Z" });
    issues.main.events!.push({
      event: "unlabeled",
      created_at: "2026-01-01T00:00:00Z",
      label: { name: "pending" },
    });
    issues.main.events!.push({ event: "unlabeled", created_at: "2030-01-01T00:00:00Z" });
    const need = await readRepairNeed(issues.github.client, issue);
    assert.equal(need?.kind, "new");
    assert.equal(need?.pending, null);
  });

  it("is nothing when the repair stage itself failed for this stop (R4.50)", async () => {
    const issues = fakeIssues(fakeIssue({ labels: ["scope"] }));
    await requestPerson(issues.github.client, issue, gitFailed(), url, "repair");
    assert.equal(await readRepairNeed(issues.github.client, issue), null);
  });

  it("ignores an unreadable record and other authors' comments", async () => {
    const issues = await stopped(gitFailed());
    seedComment(issues, issues.main, "<!-- nibfin:repair -->\nNot a state line.");
    const [pending] = issues.marked("pending");
    const forged = formatRepairRecord(
      {
        for: pendingDigest(pending.body),
        status: "needs-person",
        action: "advice",
        handled: [],
      },
      { category: "x", reason: "x", evidence: "x", done: "x", advice: "x" },
    );
    seedComment(issues, issues.main, `<!-- nibfin:repair -->\n${forged}`, 77);
    freshReads(issues.github.client);
    const need = await readRepairNeed(issues.github.client, issue);
    assert.equal(need?.kind, "new");
    assert.equal(need?.record, null);
  });
});

describe("runRepair", () => {
  it("retries a temporary stop and removes pending (R4.42)", async () => {
    const issues = await stopped(gitFailed());
    const { clock, slept } = testClock();
    assert.equal(await repair(issues, clock), "released");
    assert.deepEqual(slept, []);
    assert.ok(!issues.main.labels.includes("pending"));
    const { body, state } = record(issues);
    const [pending] = issues.marked("pending");
    assert.deepEqual(state, {
      for: pendingDigest(pending.body),
      status: "repairing",
      action: "retry",
      handled: ["STAGE_GIT_FAILED"],
    });
    assert.match(body, /- Category: external temporary problem\n/);
    assert.match(body, /- Reason: The stop for `STAGE_GIT_FAILED` looks temporary/);
    assert.ok(
      body.includes(`- Evidence: code \`STAGE_GIT_FAILED\`, [the \`pending\` comment](`),
    );
    assert.ok(body.includes(`, run ${url}\n`));
    assert.ok(!body.includes("git failed"));
    assert.ok(body.includes("calls for (automatic rerun 1 of 3)."));
    assert.ok(body.includes("until 3 reruns are used; then `pending` stays"));
  });

  it("leaves the run out of the evidence when the stop has none", async () => {
    const issues = fakeIssues(fakeIssue({ labels: ["scope"] }));
    await requestPerson(issues.github.client, issue, gitFailed(), undefined);
    assert.equal(await repair(issues, testClock().clock), "released");
    assert.match(
      record(issues).body,
      /- Evidence: code `STAGE_GIT_FAILED`, \[the `pending` comment\]\([^)]+\)\n/,
    );
  });

  it("retries a temporary code 3 times, then hands it to the agent", async () => {
    const issues = await stopped(gitFailed());
    for (const step of [1, 2, 3]) {
      if (step > 1) {
        await stopAgain(issues, gitFailed(`again ${step}`), 900 + step);
      }
      freshReads(issues.github.client);
      assert.equal(await repair(issues, testClock().clock), "released");
      const { body, state } = record(issues);
      assert.equal(state.action, "retry");
      assert.deepEqual(state.handled, Array(step).fill("STAGE_GIT_FAILED"));
      assert.ok(body.includes(`(automatic rerun ${step} of 3)`), body);
    }
    await stopAgain(issues, gitFailed("a fourth time"), 904);
    freshReads(issues.github.client);
    const fake = fakeDispatcher();
    assert.equal(await repair(issues, testClock().clock, fake.dispatcher), "agent");
    assert.deepEqual(fake.calls, ["plan", "dispatch 5"]);
    assert.ok(issues.main.labels.includes("pending"));
    const { body, state } = record(issues);
    assert.equal(state.status, "repairing");
    assert.equal(state.action, "agent");
    assert.deepEqual(state.handled, Array(3).fill("STAGE_GIT_FAILED"));
    assert.match(body, /- Category: being classified\n/);
    assert.match(body, /- Done: Dispatched the repair agent\./);
  });

  it("retries another temporary code after one was handled", async () => {
    const issues = await stopped(gitFailed());
    await repair(issues, testClock().clock);
    const read = new GitHubError("GITHUB_READ_FAILED", "read", new Error("x"));
    await stopAgain(issues, read, 901);
    assert.equal(await repair(issues, testClock().clock), "released");
    assert.deepEqual(record(issues).state.handled, [
      "STAGE_GIT_FAILED",
      "GITHUB_READ_FAILED",
    ]);
  });

  it("waits in the Job for a usage-limit reset, then removes pending", async () => {
    const reset = new Date(start + 2 * 60 * minute).toISOString();
    const issues = await stopped(usageLimit(reset));
    const { clock, slept } = testClock();
    assert.equal(await repair(issues, clock), "released");
    assert.deepEqual(slept, [2 * 60 * minute + minute]);
    assert.ok(!issues.main.labels.includes("pending"));
    const { body, state } = record(issues);
    assert.equal(state.action, "wait");
    assert.equal(state.reset, reset);
    assert.deepEqual(state.handled, ["AGENT_USAGE_LIMIT"]);
    assert.match(body, /- Category: external temporary problem \(provider usage limit\)/);
    assert.ok(body.includes(`waiting in its route Job until \`${reset}\``));
  });

  it("waits up to the Job limit and no longer", async () => {
    const last = new Date(start + (jobLimitMinutes - 1) * minute).toISOString();
    assert.equal(
      await repair(await stopped(usageLimit(last)), testClock().clock),
      "released",
    );
    const late = new Date(start + (jobLimitMinutes - 1) * minute + 1000).toISOString();
    const issues = await stopped(usageLimit(late));
    assert.equal(await repair(issues, testClock().clock), "advised");
    const { body, state } = record(issues);
    assert.equal(state.status, "needs-person");
    assert.deepEqual(state.handled, []);
    assert.ok(body.includes(`it resets at \`${late}\`, which Nibfin cannot wait for`));
    assert.ok(body.includes(`Remove the \`pending\` label after \`${late}\`.`));
  });

  it("advises with the reported reset when it is not an exact time", async () => {
    for (const reset of ["Nov 27th, 2026 6:00 PM", "2026-13-45T99:00:00Z"]) {
      const issues = await stopped(usageLimit(reset));
      assert.equal(await repair(issues, testClock().clock), "advised");
      assert.ok(record(issues).body.includes(`after \`${reset}\``));
      assert.ok(issues.main.labels.includes("pending"));
    }
  });

  it("advises when the CLI reported no reset", async () => {
    const issues = await stopped(usageLimit());
    assert.equal(await repair(issues, testClock().clock), "advised");
    assert.match(record(issues).body, /the CLI did not report when it resets/);
  });

  it("advises on a second usage-limit stop", async () => {
    const reset = new Date(start).toISOString();
    const issues = await stopped(usageLimit(reset));
    await repair(issues, testClock().clock);
    await stopAgain(issues, usageLimit(reset), 901);
    assert.equal(await repair(issues, testClock().clock), "advised");
    assert.match(
      record(issues).body,
      /provider usage limit\)\n- Reason: This Issue stopped/,
    );
  });

  describe("an invalid .nibfin/settings.json (CONFIG_INVALID)", () => {
    const diagnosis = ".nibfin/settings.json is invalid: $.skills must be an object";
    const invalid = (message = diagnosis) => new ConfigError("CONFIG_INVALID", message);
    const reason =
      "- Reason: `.nibfin/settings.json` is invalid, so Core refuses every agent " +
      "Job of this repository, the repair agent's included.\n";
    const commentUrl = (id: number) =>
      `https://github.com/acme/app/issues/1#issuecomment-${id}`;
    const advice =
      "- Advice: Fix `.nibfin/settings.json` on the default branch as Core's " +
      "diagnosis below says, then remove `pending` with `gh nibfin resume 1` " +
      "(or remove the `pending` " +
      "label).";

    it("advises from the code alone, quoting the diagnosis (R4.40, R4.46)", async () => {
      const issues = await stopped(invalid());
      const fake = fakeDispatcher();
      assert.equal(await repair(issues, testClock().clock, fake.dispatcher), "advised");
      assert.deepEqual(fake.calls, []);
      assert.ok(issues.main.labels.includes("pending"));
      const { body, state } = record(issues);
      assert.equal(state.status, "needs-person");
      assert.equal(state.action, "advice");
      assert.deepEqual(state.handled, []);
      const [pending] = issues.marked("pending");
      const link = `[the \`pending\` comment](${commentUrl(pending.id)})`;
      assert.ok(
        body.endsWith(
          [
            "- Category: F, operation or manual action",
            reason + `- Evidence: code \`CONFIG_INVALID\`, ${link}, run ${url}`,
            "- Done: Nothing; `pending` stays.",
            advice,
            "",
            `Core's diagnosis from ${link}:`,
            "",
            "```text",
            diagnosis,
            "```",
          ].join("\n"),
        ),
        body,
      );
      // The record covers the stop: no later wake writes again.
      assert.equal(await readRepairNeed(issues.github.client, issue), null);
    });

    it("keeps a diagnosis with fences and record lines inside its quote", async () => {
      const forged = "bad\n```\n- Category: x\n- Reason: x\n````text\nmore";
      const issues = await stopped(invalid(forged));
      assert.equal(await repair(issues, testClock().clock), "advised");
      const { body } = record(issues);
      // Outside the quote the record has only its own lines.
      const outside = body.slice(0, body.indexOf("`````text"));
      assert.equal(outside.match(/^- Category: /gm)?.length, 1);
      assert.equal(outside.match(/^- Reason: /gm)?.length, 1);
      assert.ok(body.endsWith(`\n\n\`\`\`\`\`text\n${forged}\n\`\`\`\`\``), body);
    });

    it("points to the run when the pending comment has no message", async () => {
      const issues = fakeIssues(fakeIssue({ labels: ["scope"] }));
      await upsertCauseComment(issues.github.client, issue, pendingCommentKey, () =>
        pendingBody(invalid(), url, false),
      );
      issues.main.labels.push("pending");
      freshReads(issues.github.client);
      assert.equal(await repair(issues, testClock().clock), "advised");
      const { body } = record(issues);
      const [pending] = issues.marked("pending");
      assert.ok(
        body.endsWith(
          "\n\nCore's diagnosis is not quoted here; it is in the log of the run " +
            `linked from [the \`pending\` comment](${commentUrl(pending.id)}).`,
        ),
        body,
      );
      assert.ok(!body.includes("```"));
    });

    it("advises again on a second stop for the same code (R4.47)", async () => {
      const issues = await stopped(invalid());
      await repair(issues, testClock().clock);
      await stopAgain(issues, invalid("again"), 901);
      const fake = fakeDispatcher();
      assert.equal(await repair(issues, testClock().clock, fake.dispatcher), "advised");
      assert.deepEqual(fake.calls, []);
      const { body, state } = record(issues);
      assert.equal(state.action, "advice");
      assert.deepEqual(state.handled, []);
      assert.ok(body.includes(reason));
      assert.ok(body.endsWith("```text\nagain\n```"), body);
    });

    it("still hands a bad skill path to the agent", async () => {
      const error = new ConfigError("CONFIG_SKILL_PATH_INVALID", "$.skills.deliver.path");
      const issues = await stopped(error);
      const fake = fakeDispatcher();
      assert.equal(await repair(issues, testClock().clock, fake.dispatcher), "agent");
      assert.equal(record(issues).state.action, "agent");
    });
  });

  it("hands a code it cannot decide and a stop without a code to the agent", async () => {
    for (const error of [new StageError("STAGE_BLOCKED", "x"), new Error("x")]) {
      const issues = await stopped(error);
      const fake = fakeDispatcher();
      assert.equal(await repair(issues, testClock().clock, fake.dispatcher), "agent");
      assert.deepEqual(fake.calls, ["plan", "dispatch 5"]);
      const { state } = record(issues);
      assert.equal(state.action, "agent");
      assert.deepEqual(state.handled, []);
    }
  });

  it("advises when no Nibfin host of an Assignee can run the agent", async () => {
    const issues = await stopped(new StageError("STAGE_BLOCKED", "x"));
    const fake = fakeDispatcher({ kind: "none" });
    assert.equal(await repair(issues, testClock().clock, fake.dispatcher), "advised");
    const { body, state } = record(issues);
    assert.equal(state.status, "needs-person");
    assert.equal(state.action, "advice");
    assert.match(
      body,
      new RegExp("- Reason: No Nibfin station of an Assignee " +
        "can run the repair agent\\."),
    );
    assert.ok(issues.main.labels.includes("pending"));
    assert.equal(await readRepairNeed(issues.github.client, issue), null);
  });

  it("never hands a usage limit to the agent (R4.43)", async () => {
    const issues = await stopped(usageLimit());
    const fake = fakeDispatcher();
    assert.equal(await repair(issues, testClock().clock, fake.dispatcher), "advised");
    assert.deepEqual(fake.calls, []);
  });

  /** Seeds a `repairing` record with `action` for the current `pending` comment. */
  async function seedRecord(issues: FakeIssues, action: RepairAction) {
    const [pending] = issues.marked("pending");
    const state = {
      for: pendingDigest(pending.body),
      status: "repairing",
      action,
      handled: [],
    } as const;
    const text = { category: "c", reason: "r", evidence: "e", done: "d", advice: "a" };
    await upsertMarkedComment(
      issues.github.client,
      issue,
      "repair",
      formatRepairRecord(state, text),
    );
  }

  it("ends a resumed agent record without dispatching again (R4.50)", async () => {
    const issues = await stopped(new StageError("STAGE_BLOCKED", "x"));
    await seedRecord(issues, "agent");
    const fake = fakeDispatcher();
    const writes = issues.github.writes().length;
    const error = await rejection(repair(issues, testClock().clock, fake.dispatcher));
    assert.ok(error instanceof StageError);
    assert.equal(error.code, "STAGE_REPAIR_ENDED");
    assert.equal(
      error.message,
      "The repair Job for this stop ended without a result, so the repair agent's " +
        "step was not completed.",
    );
    assert.deepEqual(fake.calls, []);
    assert.equal(issues.github.writes().length, writes);
  });

  it("releases a resumed amend record: the Issue change is already applied", async () => {
    const issues = await stopped(new StageError("STAGE_BLOCKED", "x"));
    await seedRecord(issues, "amend");
    const fake = fakeDispatcher();
    freshReads(issues.github.client);
    const writes = issues.github.writes().length;
    assert.equal(await repair(issues, testClock().clock, fake.dispatcher), "released");
    assert.deepEqual(fake.calls, []);
    assert.deepEqual(
      issues.github.writes().slice(writes).map((call) => `${call.method} ${call.path}`),
      ["DELETE /repos/acme/app/issues/1/labels/pending"],
    );
    assert.ok(!issues.main.labels.includes("pending"));
  });

  it("keeps a resumed rerun while required checks are pending", async () => {
    const world = await deliveryWorld({ noShape: true });
    const { issues } = world;
    await stopAgain(issues, new StageError("STAGE_BLOCKED", "x"), 900);
    await seedRecord(issues, "rerun");
    const head = openPull(world, [checkRun(55, "verify", { status: "in_progress" })]);
    freshReads(issues.github.client);
    const writes = issues.github.writes().length;
    assert.equal(await repair(issues, testClock().clock), "stopped");
    assert.equal(issues.github.writes().length, writes);
    assert.ok(issues.main.labels.includes("pending"));
    world.checkRuns.set(head, [checkRun(56, "verify", { conclusion: "failure" })]);
    freshReads(issues.github.client);
    assert.equal(await repair(issues, testClock().clock), "released");
    assert.ok(!issues.main.labels.includes("pending"));
  });

  it("keeps a resumed rerun while a CD run of the merge is pending", async () => {
    const world = await deliveryWorld({ noShape: true });
    const { issues } = world;
    await stopAgain(issues, new StageError("STAGE_BLOCKED", "x"), 900);
    await seedRecord(issues, "rerun");
    failedCd(world);
    const cd = (options: { status?: string; conclusion: string | null }) => [
      workflowRun(2, { name: "CD", sha: "merge-5", ...options }),
    ];
    world.pushRuns = cd({ status: "in_progress", conclusion: null });
    freshReads(issues.github.client);
    const writes = issues.github.writes().length;
    assert.equal(await repair(issues, testClock().clock), "stopped");
    assert.equal(issues.github.writes().length, writes);
    assert.ok(issues.main.labels.includes("pending"));
    world.pushRuns = cd({ conclusion: "success" });
    freshReads(issues.github.client);
    assert.equal(await repair(issues, testClock().clock), "released");
    assert.ok(!issues.main.labels.includes("pending"));
  });

  it("releases a resumed rerun without an open pull request", async () => {
    const issues = await stopped(new StageError("STAGE_BLOCKED", "x"));
    await seedRecord(issues, "rerun");
    assert.equal(await repair(issues, testClock().clock), "released");
  });

  it("advises when pending has no current Nibfin comment", async () => {
    const issues = fakeIssues(fakeIssue({ labels: ["scope", "pending"] }));
    assert.equal(await repair(issues, testClock().clock), "advised");
    const { body, state } = record(issues);
    assert.equal(state.for, pendingDigest(""));
    assert.match(body, /- Evidence: no Nibfin comment explaining the stop since/);
    assert.ok(issues.main.labels.includes("pending"));
  });

  it("resumes a retry after a crash between the record and the release", async () => {
    const issues = await stopped(gitFailed());
    const [pending] = issues.marked("pending");
    const state = {
      for: pendingDigest(pending.body),
      status: "repairing",
      action: "retry",
      handled: ["STAGE_GIT_FAILED"],
    } as const;
    const text = { category: "c", reason: "r", evidence: "e", done: "d", advice: "a" };
    await upsertMarkedComment(
      issues.github.client,
      issue,
      "repair",
      formatRepairRecord(state, text),
    );
    const need = await readRepairNeed(issues.github.client, issue);
    assert.equal(need?.kind, "resume");
    const before = issues.github.writes().length;
    assert.equal(
      await runRepair(
        issues.github.client,
        issue,
        need,
        testClock().clock,
        log,
        noDispatch,
      ),
      "released",
    );
    const writes = issues.github.writes().slice(before);
    assert.deepEqual(
      writes.map((call) => `${call.method} ${call.path}`),
      ["DELETE /repos/acme/app/issues/1/labels/pending"],
    );
  });

  it("resumes a wait for the time left, or at once after the reset", async () => {
    for (const [offset, expected] of [
      [30 * minute, 31 * minute],
      [-5 * minute, 0],
    ]) {
      const reset = new Date(start + offset).toISOString();
      const issues = await stopped(usageLimit(reset));
      const [pending] = issues.marked("pending");
      const state = {
        for: pendingDigest(pending.body),
        status: "repairing",
        action: "wait",
        handled: ["AGENT_USAGE_LIMIT"],
        reset,
      } as const;
      const text = { category: "c", reason: "r", evidence: "e", done: "d", advice: "a" };
      await upsertMarkedComment(
        issues.github.client,
        issue,
        "repair",
        formatRepairRecord(state, text),
      );
      const { clock, slept } = testClock();
      assert.equal(await repair(issues, clock), "released");
      assert.deepEqual(slept, [expected]);
    }
  });

  it("stops without a write when the Issue changes during the wait", async () => {
    const changes: Array<[string, (issues: FakeIssues) => void | Promise<void>]> = [
      [
        "a person removes pending",
        (issues) => {
          issues.main.labels.splice(issues.main.labels.indexOf("pending"), 1);
          unlabel(issues.main, "pending");
        },
      ],
      ["a person pauses the Issue", (issues) => void issues.main.labels.push("pause")],
      ["the Issue is closed", (issues) => void (issues.main.state = "closed")],
      [
        "a new stop rewrites the pending comment",
        (issues) => {
          const [pending] = issues.marked("pending");
          pending.body = pending.body.replace("runs/900", "runs/901");
        },
      ],
    ];
    for (const [name, change] of changes) {
      const reset = new Date(start + 10 * minute).toISOString();
      const issues = await stopped(usageLimit(reset));
      let writes = 0;
      const { clock } = testClock(async () => {
        await change(issues);
        writes = issues.github.writes().length;
      });
      assert.equal(await repair(issues, clock), "stopped", name);
      assert.equal(issues.github.writes().length, writes, name);
    }
  });

  it("fails unconfirmed when the read-back labels still have pending", async () => {
    const issues = await stopped(gitFailed());
    issues.github.routes.set("DELETE /repos/acme/app/issues/1/labels/pending", {
      data: [{ name: "pending" }],
    });
    const error = await rejection(repair(issues, testClock().clock));
    assert.ok(error instanceof GitHubError);
    assert.equal(error.code, "GITHUB_WRITE_UNCONFIRMED");
    assert.match(error.message, /remove pending/);
  });

  it("uses the system clock outside tests", async () => {
    assert.equal(typeof systemClock.now(), "number");
    assert.ok(systemClock.jobStart <= systemClock.now());
    await systemClock.sleep(0);
  });
});

describe("runRepair and a chosen option (#779)", () => {
  async function chosenThenStopped() {
    const issues = fakeIssues(fakeIssue({ labels: ["scope"] }));
    permissions(issues);
    await writeOptionsRecord(issues);
    const decision = decide(issues, 2);
    await stopAgain(issues, gitFailed(), 901);
    freshReads(issues.github.client);
    const before = issues.github.writes().length;
    return { issues, decision, before };
  }

  it("saves the choice before a later stop replaces the options record", async () => {
    const { issues, decision, before } = await chosenThenStopped();
    assert.equal(await repair(issues, testClock().clock), "released");
    const options = issues.main.comments.find((comment) =>
      comment.body.startsWith("<!-- nibfin:repair -->"),
    )!;
    assert.deepEqual(
      issues.github
        .writes()
        .slice(before, before + 2)
        .map((call) => `${call.method} ${call.path}`),
      [
        "POST /repos/acme/app/issues/1/comments",
        `PATCH /repos/acme/app/issues/comments/${options.id}`,
      ],
    );
    assert.equal(record(issues).state.action, "retry");
    const [stored] = issues.marked("choice");
    const choice = parseChoice(stored.body);
    assert.equal(choice?.status, "chosen");
    assert.equal(choice?.comment, decision.id);
    assert.equal(choice?.option, 2);
    freshReads(issues.github.client);
    const state = await readChoice(issues.github.client, issue);
    assert.equal(state?.status, "chosen");
  });

  it("saves nothing when no decision was taken (R4.52)", async () => {
    const issues = fakeIssues(fakeIssue({ labels: ["scope"] }));
    permissions(issues);
    await writeOptionsRecord(issues);
    await stopAgain(issues, gitFailed(), 901);
    freshReads(issues.github.client);
    assert.equal(await repair(issues, testClock().clock), "released");
    assert.deepEqual(issues.marked("choice"), []);
  });

  it("saves the choice before handing a stop to the agent", async () => {
    const { issues } = await chosenThenStopped();
    await stopAgain(issues, new Error("odd"), 902);
    freshReads(issues.github.client);
    assert.equal(await repair(issues, testClock().clock), "agent");
    assert.equal(issues.marked("choice").length, 1);
  });
});

describe("the comment that explains the current stop", () => {
  const scopeMarker = "<!-- nibfin:scope-request -->";
  const person =
    "Only a person can decide how this request continues, so Nibfin added `pending`." +
    "\n\nJudgment: Needs a person";

  /** Scope's person outcome: its comment (fresh stop line at `at`), then `pending`. */
  async function scopeStop(
    issues: FakeIssues,
    text = person,
    facts?: CauseFacts,
    at = new Date(),
  ) {
    await upsertCauseComment(
      issues.github.client,
      issue,
      scopeRequestCommentKey,
      () => text,
      facts,
      () => at,
    );
    addPending(issues);
  }

  function addPending(issues: FakeIssues) {
    if (!issues.main.labels.includes("pending")) {
      issues.main.labels.push("pending");
    }
    freshReads(issues.github.client);
  }

  /** A person removes `pending`. */
  function removePending(issues: FakeIssues) {
    issues.main.labels.splice(issues.main.labels.indexOf("pending"), 1);
    unlabel(issues.main, "pending");
    freshReads(issues.github.client);
  }

  const scopeIssue = () => fakeIssues(fakeIssue({ labels: ["scope"] }));

  it("finds an updated scope-request comment after pending came back", async () => {
    const issues = scopeIssue();
    // The comment of an earlier Scope round, created before `pending` was removed.
    const seeded = seedComment(issues, issues.main, `${scopeMarker}\n${person}`);
    addPending(issues);
    removePending(issues);
    await scopeStop(issues);
    const [comment] = issues.marked(scopeRequestCommentKey);
    assert.equal(comment.id, seeded.id);
    assert.equal(comment.versions, 2);
    const need = await readRepairNeed(issues.github.client, issue);
    assert.equal(need?.kind, "new");
    assert.equal(need?.pending?.key, scopeRequestCommentKey);
    assert.equal(need?.pending?.id, seeded.id);
    assert.equal(need?.pending?.digest, pendingDigest(comment.body));
    const fake = fakeDispatcher();
    assert.equal(await repair(issues, testClock().clock, fake.dispatcher), "agent");
    assert.deepEqual(fake.calls, ["plan", "dispatch 5"]);
    const { body, state } = record(issues);
    assert.equal(state.for, pendingDigest(comment.body));
    assert.equal(state.action, "agent");
    assert.match(body, /- Evidence: code `none`, \[the `scope-request` comment\]\(/);
    const input = await readRepairInput(issues.github.client, issue, true);
    assert.equal(recordApplies(input), true);
    assert.equal(input.record?.status, "repairing");
  });

  it("finds a Scope comment written before the stop line existed", async () => {
    const issues = scopeIssue();
    addPending(issues);
    removePending(issues);
    seedComment(issues, issues.main, `${scopeMarker}\n${person}`);
    addPending(issues);
    const need = await readRepairNeed(issues.github.client, issue);
    assert.equal(need?.pending?.key, scopeRequestCommentKey);
    assert.equal(await repair(issues, testClock().clock), "agent");
  });

  it("finds an updated pending comment with the same text after a removal", async () => {
    const issues = await stopped(gitFailed());
    const [before] = issues.marked("pending");
    const first = before.body;
    removePending(issues);
    // The same failure in the same run: only the stop line differs.
    await new Promise((resolve) => setTimeout(resolve, 5));
    await stopAgain(issues, gitFailed(), 900);
    freshReads(issues.github.client);
    const [after] = issues.marked("pending");
    assert.equal(after.id, before.id);
    assert.notEqual(after.body, first);
    assert.equal(after.body.split("\n").slice(2).join("\n"),
      first.split("\n").slice(2).join("\n"));
    const need = await readRepairNeed(issues.github.client, issue);
    assert.equal(need?.pending?.key, "pending");
    assert.equal(need?.pending?.digest, pendingDigest(after.body));
  });

  it("finds Scope's same text written again after a removal", async () => {
    const issues = scopeIssue();
    await scopeStop(issues, person, undefined, new Date("2026-11-27T16:57:13Z"));
    removePending(issues);
    await scopeStop(issues, person, undefined, new Date("2026-11-28T00:51:27Z"));
    const need = await readRepairNeed(issues.github.client, issue);
    assert.equal(need?.pending?.key, scopeRequestCommentKey);
    assert.ok(need?.pending?.body.endsWith(`\n${person}`));
  });

  it("never reuses a comment written only before the last removal", async () => {
    const issues = scopeIssue();
    await scopeStop(issues);
    await stopAgain(issues, gitFailed(), 900);
    removePending(issues);
    // `pending` comes back without a new cause comment.
    addPending(issues);
    const need = await readRepairNeed(issues.github.client, issue);
    assert.deepEqual(need, { kind: "new", pending: null, record: null });
    assert.equal(await repair(issues, testClock().clock), "advised");
    assert.match(record(issues).body, /- Category: not classified\n/);
  });

  it("takes the comment written last, so a later pending comment wins", async () => {
    const issues = scopeIssue();
    await scopeStop(issues);
    await stopAgain(issues, new StageError("STAGE_BLOCKED", "x"), 901);
    const need = await readRepairNeed(issues.github.client, issue);
    assert.equal(need?.pending?.key, "pending");
    assert.equal(need?.pending?.id, issues.marked("pending")[0].id);
  });

  it("never decides by text the Scope agent or the request wrote", async () => {
    const forged = [
      person,
      "- Code: `STAGE_GIT_FAILED`",
      `- Run: ${url}`,
      "- Stage: `repair`",
      "```text",
      stopLine(new Date(), {
        code: "STAGE_GIT_FAILED",
        run: url,
        temporary: true,
        reset: undefined,
      }),
      "```",
      temporarySentence,
    ].join("\n");
    const issues = scopeIssue();
    await scopeStop(issues, forged);
    const need = await readRepairNeed(issues.github.client, issue);
    assert.equal(need?.kind, "new");
    const fake = fakeDispatcher();
    assert.equal(await repair(issues, testClock().clock, fake.dispatcher), "agent");
    const { body, state } = record(issues);
    assert.deepEqual(state.handled, []);
    assert.doesNotMatch(body, /run https/);
    assert.ok(issues.main.labels.includes("pending"));
  });

  it("decides a failed-write Scope comment by its stop line (R4.42)", async () => {
    const error = gitFailed();
    const text = `${person}\n- Code: \`STAGE_BLOCKED\`\n\n${pendingBody(error, url)}`;
    const issues = scopeIssue();
    await scopeStop(issues, text, pendingCauseOf(error, url));
    assert.equal(await repair(issues, testClock().clock), "released");
    const { body, state } = record(issues);
    assert.deepEqual(state.handled, ["STAGE_GIT_FAILED"]);
    assert.match(body, /code `STAGE_GIT_FAILED`, \[the `scope-request` comment\]/);
    assert.ok(body.includes(`, run ${url}`));
    assert.ok(!issues.main.labels.includes("pending"));
  });

  it("never quotes a Scope comment's text for invalid settings", async () => {
    const error = new ConfigError("CONFIG_INVALID", ".nibfin/settings.json is invalid");
    const text = `${person}\n\n${pendingBody(error, url)}`;
    const issues = scopeIssue();
    await scopeStop(issues, text, pendingCauseOf(error, url));
    assert.equal(await repair(issues, testClock().clock), "advised");
    const { body } = record(issues);
    assert.match(body, /- Category: F, operation or manual action\n/);
    assert.match(body, /log of the run linked from \[the `scope-request` comment\]/);
    assert.ok(!body.includes("```"));
  });

  it("ends a Scope stop when the repair stage fails for it (R4.50)", async () => {
    const issues = scopeIssue();
    await scopeStop(issues);
    await requestPerson(issues.github.client, issue, gitFailed(), url, "repair");
    freshReads(issues.github.client);
    assert.equal(await readRepairNeed(issues.github.client, issue), null);
  });

  it("stops applying an old record once Scope rewrote its comment", async () => {
    const issues = scopeIssue();
    await scopeStop(issues, person, undefined, new Date("2026-11-27T16:57:13Z"));
    assert.equal(await repair(issues, testClock().clock), "agent");
    removePending(issues);
    await scopeStop(issues, person, undefined, new Date("2026-11-28T00:51:27Z"));
    const input = await readRepairInput(issues.github.client, issue, true);
    assert.equal(input.pendingComment?.key, scopeRequestCommentKey);
    assert.equal(recordApplies(input), false);
    assert.equal((await readRepairNeed(issues.github.client, issue))?.kind, "new");
  });
});

describe("readConfigInvalidRepair", () => {
  const invalid = () =>
    new ConfigError("CONFIG_INVALID", `${configFileName} is invalid: x`);

  it("tolerates a current CONFIG_INVALID stop, with its need", async () => {
    const issues = await stopped(invalid());
    const found = await readConfigInvalidRepair(issues.github.client, issue);
    assert.equal(found?.need?.kind, "new");
  });

  it("reports no need once a record covers the stop", async () => {
    const issues = await stopped(invalid());
    const { dispatcher } = fakeDispatcher();
    assert.equal(await repair(issues, testClock().clock, dispatcher), "advised");
    freshReads(issues.github.client);
    assert.deepEqual(await readConfigInvalidRepair(issues.github.client, issue), {
      need: null,
    });
  });

  it("does not tolerate another code, a repair-stage cause or no cause", async () => {
    const other = await stopped(gitFailed());
    assert.equal(await readConfigInvalidRepair(other.github.client, issue), null);
    const failed = await stopped(invalid());
    await requestPerson(failed.github.client, issue, invalid(), url, "repair");
    freshReads(failed.github.client);
    assert.equal(await readConfigInvalidRepair(failed.github.client, issue), null);
    const none = fakeIssues(fakeIssue({ labels: ["scope", "pending"] }));
    assert.equal(await readConfigInvalidRepair(none.github.client, issue), null);
  });

  it("does not tolerate a pending comment older than the last removal", async () => {
    const issues = await stopped(invalid());
    unlabel(issues.main, "pending");
    issues.main.events!.push({
      event: "unlabeled",
      created_at: "2030-01-01T00:00:00Z",
      label: { name: "pending" },
    });
    freshReads(issues.github.client);
    assert.equal(await readConfigInvalidRepair(issues.github.client, issue), null);
  });

  it("does not tolerate a stop whose record is still repairing", async () => {
    const issues = await stopped(invalid());
    const [pending] = issues.marked("pending");
    const state = {
      for: pendingDigest(pending.body),
      status: "repairing",
      action: "retry",
      handled: [],
    } as const;
    const text = { category: "c", reason: "r", evidence: "e", done: "d", advice: "a" };
    await upsertMarkedComment(
      issues.github.client,
      issue,
      "repair",
      formatRepairRecord(state, text),
    );
    freshReads(issues.github.client);
    assert.equal(await readConfigInvalidRepair(issues.github.client, issue), null);
  });
});
