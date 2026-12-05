import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { rateLimitAnswer, rateLimitRoute } from "../github/fake-github.test.ts";
import { freshReads, upsertMarkedComment } from "../github/index.ts";
import { StageError } from "./errors.ts";
import { type FakeIssues, fakeIssue, fakeIssues, unlabel } from "./fake-job.test.ts";
import {
  askPersonOnce,
  JobFailedError,
  pendingBody,
  pendingCauseOf,
  RateLimitedJobError,
  readPendingCause,
  reportJobFailed,
  requestPerson,
  temporarySentence,
  upsertCauseComment,
} from "./pending.ts";
import {
  formatRepairRecord,
  pendingDigest,
  type RepairAction,
  type RepairStatus, scopeRequestCommentKey,
} from "./repair-record.ts";

const issue = { owner: "acme", repo: "app", number: 1 };
const url = "https://github.com/acme/runner/actions/runs/900";
const other = "https://github.com/acme/runner/actions/runs/901";
const gitFailed = new StageError("STAGE_GIT_FAILED", "git failed");
const recordText = { category: "x", reason: "x", evidence: "x", done: "x", advice: "x" };

function pendingComment(issues: FakeIssues) {
  const comments = issues.marked("pending");
  assert.equal(comments.length, 1);
  return comments[0];
}

/** An Issue that stopped on `error` in run `run`: its `pending` comment and label. */
async function stopped(error: unknown = gitFailed, run = url): Promise<FakeIssues> {
  const issues = fakeIssues(fakeIssue({ labels: ["scope"] }));
  await requestPerson(issues.github.client, issue, error, run);
  return issues;
}

/** Writes Nibfin's repair record for the current `pending` comment. */
async function recordRepair(
  issues: FakeIssues,
  action: RepairAction,
  status: RepairStatus = "repairing",
) {
  const state = {
    for: pendingDigest(pendingComment(issues).body),
    status,
    action,
    handled: [],
  };
  await upsertMarkedComment(
    issues.github.client,
    issue,
    "repair",
    formatRepairRecord(state, recordText),
  );
  freshReads(issues.github.client);
}

function once(
  issues: FakeIssues,
  error: unknown,
  run: string | undefined,
  stage?: string,
) {
  return askPersonOnce(issues.github.client, issue, error, run, stage);
}

describe("JobFailedError", () => {
  it("names the stage and is not temporary", () => {
    const error = new JobFailedError("deliver");
    assert.equal(error.code, "JOB_FAILED");
    assert.equal(error.name, "JobFailedError");
    assert.equal(error.stage, "deliver");
    assert.equal(
      error.message,
      "The `deliver` Job failed before Nibfin could report a cause (checkout, image " +
        "pull, container start or clean up); see the run log.",
    );
    const body = pendingBody(error, url);
    assert.deepEqual(readPendingCause(body), {
      code: "JOB_FAILED",
      run: url,
      temporary: false,
      reset: undefined,
      fromRepair: false,
    });
    assert.ok(!body.includes(temporarySentence));
  });
});

describe("RateLimitedJobError", () => {
  const reset = new Date("2026-11-27T17:45:00Z");

  it("names the exhausted limit and its reset, and is temporary", () => {
    const error = new RateLimitedJobError("deliver", { resource: "core", reset });
    assert.equal(error.code, "GITHUB_RATE_LIMITED");
    assert.equal(error.name, "RateLimitedJobError");
    assert.equal(error.stage, "deliver");
    assert.equal(
      error.message,
      "The `deliver` run failed while the Nibfin account's GitHub `core` rate " +
        "limit was exhausted; it resets at `2026-11-27T17:45:00.000Z`; see the run log.",
    );
    const body = pendingBody(error, url);
    assert.deepEqual(readPendingCause(body), {
      code: "GITHUB_RATE_LIMITED",
      run: url,
      temporary: true,
      reset: undefined,
      fromRepair: false,
    });
    assert.ok(body.includes(temporarySentence));
  });
});

describe("askPersonOnce for a Job that is not the repair stage", () => {
  it("adds pending with JOB_FAILED when nothing was reported", async () => {
    const issues = fakeIssues(fakeIssue({ labels: ["scope"] }));
    assert.equal(await once(issues, new JobFailedError("route"), url, "route"), true);
    assert.ok(issues.main.labels.includes("pending"));
    const { body } = pendingComment(issues);
    assert.ok(body.includes("- Code: `JOB_FAILED`\n"));
    assert.ok(body.includes(`- Run: ${url}\n`));
    assert.ok(body.includes("The `route` Job failed before Nibfin could report"));
    assert.ok(!body.includes("- Stage:"));
    assert.match(body, /Remove the `pending` label to continue\.$/);
  });

  it("leaves a standing stop as it is", async () => {
    const issues = await stopped();
    const before = pendingComment(issues).body;
    assert.equal(
      await once(issues, new JobFailedError("deliver"), other, "deliver"),
      false,
    );
    assert.equal(pendingComment(issues).body, before);
    assert.ok(issues.main.labels.includes("pending"));
  });

  it("only adds pending when Core already reported this run", async () => {
    const issues = await stopped();
    const before = pendingComment(issues).body;
    // The label write of Core's own report failed.
    issues.main.labels.splice(issues.main.labels.indexOf("pending"), 1);
    freshReads(issues.github.client);
    assert.equal(await once(issues, new JobFailedError("shape"), url, "shape"), true);
    assert.ok(issues.main.labels.includes("pending"));
    assert.equal(pendingComment(issues).body, before);
    assert.equal(readPendingCause(before).code, "STAGE_GIT_FAILED");
  });

  it("rewrites this run's comment once a person removed pending", async () => {
    const issues = await stopped();
    issues.main.labels.splice(issues.main.labels.indexOf("pending"), 1);
    unlabel(issues.main, "pending");
    freshReads(issues.github.client);
    assert.equal(await once(issues, new JobFailedError("shape"), url, "shape"), true);
    assert.equal(readPendingCause(pendingComment(issues).body).code, "JOB_FAILED");
    assert.ok(issues.main.labels.includes("pending"));
  });

  it("writes JOB_FAILED over a comment of another run", async () => {
    const issues = await stopped(gitFailed, other);
    issues.main.labels.splice(issues.main.labels.indexOf("pending"), 1);
    freshReads(issues.github.client);
    assert.equal(await once(issues, new JobFailedError("finish"), url, "finish"), true);
    const cause = readPendingCause(pendingComment(issues).body);
    assert.equal(cause.code, "JOB_FAILED");
    assert.equal(cause.run, url);
  });

  it("does not match a comment without a run when the run is unknown", async () => {
    const issues = fakeIssues(fakeIssue({ labels: ["scope"] }));
    await requestPerson(issues.github.client, issue, gitFailed, undefined);
    issues.main.labels.splice(issues.main.labels.indexOf("pending"), 1);
    freshReads(issues.github.client);
    assert.equal(await once(issues, new JobFailedError("route"), undefined), true);
    const { body } = pendingComment(issues);
    assert.equal(readPendingCause(body).code, "JOB_FAILED");
    assert.ok(body.includes("- Run: unknown\n"));
  });

  it("passes another error through as it is", async () => {
    const issues = fakeIssues(fakeIssue({ labels: ["scope"] }));
    assert.equal(await once(issues, gitFailed, url), true);
    const cause = readPendingCause(pendingComment(issues).body);
    assert.equal(cause.code, "STAGE_GIT_FAILED");
    assert.equal(cause.temporary, true);
  });
});

describe("askPersonOnce after a Scope comment", () => {
  const person = "Only a person can decide how this request continues.";
  const unconfirmed = new StageError("STAGE_GIT_FAILED", "push failed");

  /** Scope wrote its comment for this run, and adding `pending` failed. */
  async function scopeStopped(failed: boolean): Promise<FakeIssues> {
    const issues = fakeIssues(fakeIssue({ labels: ["scope"] }));
    await upsertCauseComment(
      issues.github.client,
      issue,
      scopeRequestCommentKey,
      (withMessage) =>
        failed ? `${person}\n\n${pendingBody(unconfirmed, url, withMessage)}` : person,
      failed ? pendingCauseOf(unconfirmed, url) : undefined,
    );
    freshReads(issues.github.client);
    return issues;
  }

  it("only adds pending after the failed-write comment of this run", async () => {
    const issues = await scopeStopped(true);
    const [before] = issues.marked(scopeRequestCommentKey);
    const body = before.body;
    assert.equal(await once(issues, new JobFailedError("scope"), url, "scope"), true);
    assert.ok(issues.main.labels.includes("pending"));
    assert.deepEqual(issues.marked("pending"), []);
    assert.equal(issues.marked(scopeRequestCommentKey)[0].body, body);
  });

  it("writes the generic cause after a failed-write comment of another run", async () => {
    const issues = await scopeStopped(true);
    assert.equal(await once(issues, new JobFailedError("scope"), other, "scope"), true);
    assert.equal(readPendingCause(pendingComment(issues).body).code, "JOB_FAILED");
  });

  it("writes the generic cause after a plain Scope comment", async () => {
    const issues = await scopeStopped(false);
    assert.equal(await once(issues, new JobFailedError("scope"), url, "scope"), true);
    const cause = readPendingCause(pendingComment(issues).body);
    assert.equal(cause.code, "JOB_FAILED");
    assert.equal(cause.run, url);
    assert.ok(issues.main.labels.includes("pending"));
  });
});

describe("askPersonOnce for a repair Job", () => {
  const repairFailed = () => new JobFailedError("repair");

  it("does nothing without pending", async () => {
    const issues = fakeIssues(fakeIssue({ labels: ["scope"] }));
    assert.equal(await once(issues, repairFailed(), other, "repair"), false);
    assert.deepEqual(issues.marked("pending"), []);
    assert.ok(!issues.main.labels.includes("pending"));
  });

  it("does nothing without a repair record", async () => {
    const issues = await stopped();
    const before = pendingComment(issues).body;
    assert.equal(await once(issues, repairFailed(), other, "repair"), false);
    assert.equal(pendingComment(issues).body, before);
  });

  it("ends the stop while an agent record covers it (R4.50)", async () => {
    const issues = await stopped();
    await recordRepair(issues, "agent");
    assert.equal(await once(issues, repairFailed(), other, "repair"), true);
    const { body } = pendingComment(issues);
    const cause = readPendingCause(body);
    assert.equal(cause.code, "JOB_FAILED");
    assert.equal(cause.run, other);
    assert.equal(cause.fromRepair, true);
    assert.ok(issues.main.labels.includes("pending"));
  });

  it("keeps another error's message under an agent record", async () => {
    const issues = await stopped();
    await recordRepair(issues, "agent");
    assert.equal(await once(issues, gitFailed, other, "repair"), true);
    const { body } = pendingComment(issues);
    assert.equal(readPendingCause(body).code, "STAGE_GIT_FAILED");
  });

  const finished: [string, RepairAction, RepairStatus][] = [
    ["a rerun record", "rerun", "repairing"],
    ["an amend record, whose Issue change is applied", "amend", "repairing"],
    ["a record that needs a person", "advice", "needs-person"],
    ["a record waiting for a choice", "options", "waiting-for-choice"],
  ];
  for (const [name, action, status] of finished) {
    it(`does nothing under ${name}`, async () => {
      const issues = await stopped();
      await recordRepair(issues, action, status);
      const before = pendingComment(issues).body;
      assert.equal(await once(issues, repairFailed(), other, "repair"), false);
      assert.equal(pendingComment(issues).body, before);
    });
  }

  it("does nothing once Core rewrote the stop for the repair stage", async () => {
    const issues = await stopped();
    await recordRepair(issues, "agent");
    await requestPerson(issues.github.client, issue, gitFailed, other, "repair");
    freshReads(issues.github.client);
    const before = pendingComment(issues).body;
    assert.equal(await once(issues, repairFailed(), other, "repair"), false);
    assert.equal(pendingComment(issues).body, before);
    assert.equal(readPendingCause(before).code, "STAGE_GIT_FAILED");
  });
});

describe("reportJobFailed", () => {
  it("names the cause the caller knows, keeping its code", async () => {
    const issues = fakeIssues(fakeIssue({ labels: ["deliver"] }));
    const pull = new StageError("STAGE_IMAGE_PULL_FAILED", "podman pull failed");
    const run = "job 0f8b6a52-3c1d-4e7f-9a2b-5c6d7e8f9a0b";
    const lines: string[] = [];
    const wrote = await reportJobFailed(
      issues.github.client, issue, "deliver", pull, run, (line) => lines.push(line),
    );
    assert.equal(wrote, true);
    const { body } = pendingComment(issues);
    assert.ok(body.includes("- Code: `STAGE_IMAGE_PULL_FAILED`\n"));
    assert.ok(body.includes(`- Run: ${run}\n`));
    assert.deepEqual(lines, []);
    assert.equal(
      await reportJobFailed(issues.github.client, issue, "deliver", pull, run, () => {}),
      false,
    );
    assert.equal(issues.marked("pending").length, 1);
  });
});

describe("reportJobFailed without a cause", () => {
  const report = (issues: FakeIssues, stage: string) =>
    reportJobFailed(issues.github.client, issue, stage, undefined, url, () => {});

  it("names JOB_FAILED while the account's limit has requests left", async () => {
    const issues = fakeIssues(fakeIssue({ labels: ["deliver"] }));
    assert.equal(await report(issues, "deliver"), true);
    const cause = readPendingCause(pendingComment(issues).body);
    assert.equal(cause.code, "JOB_FAILED");
    assert.equal(cause.run, url);
  });

  it("names GITHUB_RATE_LIMITED while the limit is exhausted", async () => {
    const issues = fakeIssues(fakeIssue({ labels: ["deliver"] }));
    // 2026-11-28T17:45:00Z
    issues.github.routes.set(rateLimitRoute, rateLimitAnswer({ core: 0 }, 1795887900));
    assert.equal(await report(issues, "deliver"), true);
    const { body } = pendingComment(issues);
    const cause = readPendingCause(body);
    assert.equal(cause.code, "GITHUB_RATE_LIMITED");
    assert.equal(cause.temporary, true);
    assert.ok(
      body.includes(
        "`core` rate limit was exhausted; it resets at `2026-11-28T17:45:00.000Z`",
      ),
    );
  });

  it("reads no limit for a repair Job, whose cause is JOB_FAILED", async () => {
    const issues = await stopped();
    await recordRepair(issues, "agent");
    issues.github.routes.set(rateLimitRoute, rateLimitAnswer({ core: 0 }));
    freshReads(issues.github.client);
    assert.equal(
      await reportJobFailed(
        issues.github.client, issue, "repair", undefined, other, () => {},
      ),
      true,
    );
    assert.ok(!issues.github.calls.some((call) => call.path === "/rate_limit"));
    const cause = readPendingCause(pendingComment(issues).body);
    assert.equal(cause.code, "JOB_FAILED");
    assert.equal(cause.fromRepair, true);
  });
});
