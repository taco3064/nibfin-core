import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  paged,
  rateLimitAnswer,
  rateLimitRoute,
} from "../github/fake-github.test.ts";
import { freshReads, upsertMarkedComment } from "../github/index.ts";
import { type FakeRunner, fakeRunner, runRepo } from "../route/fake-runner.test.ts";
import { StageError } from "./errors.ts";
import { type FakeIssues, fakeIssue, fakeIssues, unlabel } from "./fake-job.test.ts";
import { readPendingCause, requestPerson, temporarySentence } from "./pending.ts";
import { readRepairNeed } from "./repair.ts";
import {
  amendmentNote,
  formatRepairRecord,
  pendingDigest,
  type RepairAction,
} from "./repair-record.ts";
import { checkEndedRun, type EndedResult, type EndedRunInput } from "./run-ended.ts";

const issue = { owner: "acme", repo: "app", number: 1 };
const url = "https://github.com/acme/runner/actions/runs/900";
const other = "https://github.com/acme/runner/actions/runs/800";
const gitFailed = new StageError("STAGE_GIT_FAILED", "git failed");
const recordText = { category: "x", reason: "x", evidence: "x", done: "x", advice: "x" };
const jobsRoute = "GET /repos/acme/runner/actions/runs/900/jobs";
const limitLine = "2026-11-27T16:45:01Z ##[error]API rate limit exceeded for user ID 42.";

interface World {
  issues: FakeIssues;
  runner: FakeRunner;
  logs: string[];
}

function world(labels = ["scope"], state: "open" | "closed" = "open"): World {
  const issues = fakeIssues(fakeIssue({ labels, state }));
  const runner = fakeRunner(issues.github);
  return { issues, runner, logs: [] };
}

/** This run's jobs: `job / stage` with `conclusion` and its log, and two skipped. */
function routeJobs(w: World, conclusion: string, log?: string) {
  const job = (id: number, name: string, result: string | null, status = "completed") =>
    ({ id, name, status, conclusion: result, html_url: null });
  w.issues.github.routes.set(
    jobsRoute,
    paged(
      [
        job(31, "job / stage", conclusion),
        job(32, "job / finish", "skipped"),
        job(33, "ended", null, "in_progress"),
      ],
      "jobs",
    ),
  );
  if (log !== undefined) {
    w.issues.github.routes.set("GET /repos/acme/runner/actions/jobs/31/logs", {
      data: log,
    });
  }
}

function check(
  w: World,
  stage = "deliver",
  result: EndedResult = "failure",
): Promise<"reported" | "left"> {
  const input: EndedRunInput = { issue, stage, result, runRepo, runId: 900, url };
  freshReads(w.issues.github.client);
  return checkEndedRun(w.issues.github.client, input, (line) => w.logs.push(line));
}

function cause(w: World) {
  const comments = w.issues.marked("pending");
  assert.equal(comments.length, 1);
  return { ...readPendingCause(comments[0].body), body: comments[0].body };
}

function writes(w: World) {
  return w.issues.github.writes().map((call) => `${call.method} ${call.path}`);
}

/** The Issue stopped on `error` in run `run`, with its `pending` comment and label. */
async function stop(w: World, error: unknown = gitFailed, run = other) {
  await requestPerson(w.issues.github.client, issue, error, run);
  freshReads(w.issues.github.client);
}

async function recordRepair(w: World, action: RepairAction) {
  const [comment] = w.issues.marked("pending");
  const state = {
    for: pendingDigest(comment.body),
    status: "repairing" as const,
    action,
    handled: [],
    ...(action === "wait" ? { reset: "2026-11-28T17:45:00Z" } : {}),
  };
  await upsertMarkedComment(
    w.issues.github.client,
    issue,
    "repair",
    formatRepairRecord(state, recordText),
  );
  freshReads(w.issues.github.client);
}

function removePendingLabel(w: World, event: boolean) {
  const { labels } = w.issues.main;
  labels.splice(labels.indexOf("pending"), 1);
  if (event) {
    unlabel(w.issues.main, "pending");
  }
}

describe("checkEndedRun without a report", () => {
  it("reports JOB_FAILED with the Job's result", async () => {
    for (const result of ["failure", "cancelled"] as const) {
      const w = world();
      routeJobs(w, result === "failure" ? "failure" : "cancelled", "step failed\n");
      assert.equal(await check(w, "deliver", result), "reported");
      const { code, run, temporary, body } = cause(w);
      assert.deepEqual(
        { code, run, temporary },
        { code: "JOB_FAILED", run: url, temporary: false },
      );
      const ended = `The \`deliver\` Job ended as \`${result}\` without a report`;
      assert.ok(body.includes(ended));
      assert.ok(w.issues.main.labels.includes("pending"));
      assert.deepEqual(w.runner.dispatched, []);
      assert.deepEqual(w.logs, ["Added pending to acme/app#1"]);
    }
  });

  it("reports JOB_FAILED when the log is absent or has no limit", async () => {
    const absent = world();
    routeJobs(absent, "failure");
    assert.equal(await check(absent), "reported");
    assert.equal(cause(absent).code, "JOB_FAILED");
    const plain = world();
    routeJobs(plain, "failure", "Error: Process completed with exit code 1.\n");
    assert.equal(await check(plain), "reported");
    assert.equal(cause(plain).code, "JOB_FAILED");
  });

  it("reports GITHUB_RATE_LIMITED with the limit while still exhausted", async () => {
    const w = world();
    routeJobs(w, "failure", `${limitLine}\n`);
    // 2026-11-28T17:45:00Z
    w.issues.github.routes.set(rateLimitRoute, rateLimitAnswer({ core: 0 }, 1795887900));
    assert.equal(await check(w, "review"), "reported");
    const { code, temporary, body } = cause(w);
    assert.equal(code, "GITHUB_RATE_LIMITED");
    assert.equal(temporary, true);
    assert.ok(body.includes(temporarySentence));
    const reset = "it resets at `2026-11-28T17:45:00.000Z`";
    assert.ok(body.includes(`\`core\` rate limit was exhausted; ${reset}`));
  });

  it("reports GITHUB_RATE_LIMITED after the limit reset, from the log only", async () => {
    const w = world();
    routeJobs(w, "cancelled", `${limitLine}\n`);
    assert.equal(await check(w, "deliver", "cancelled"), "reported");
    const { code, body } = cause(w);
    assert.equal(code, "GITHUB_RATE_LIMITED");
    assert.ok(body.includes("rate limit, which has reset since"));
  });

  it("reports a route run without a newer run as JOB_FAILED for route", async () => {
    // A route Job killed after `retry` removed `pending`, before it dispatched.
    const w = world();
    await stop(w);
    removePendingLabel(w, true);
    routeJobs(w, "failure");
    assert.equal(await check(w, "route"), "reported");
    assert.equal(cause(w).code, "JOB_FAILED");
    assert.ok(cause(w).body.includes("The `route` Job ended as `failure`"));
  });

  it("reports a re-run attempt again after a person removed pending", async () => {
    const w = world();
    routeJobs(w, "failure");
    assert.equal(await check(w), "reported");
    removePendingLabel(w, true);
    assert.equal(await check(w), "reported");
    assert.ok(w.issues.main.labels.includes("pending"));
    assert.equal(cause(w).run, url);
  });
});

describe("checkEndedRun with a report", () => {
  it("only adds the label after a crash between comment and label", async () => {
    const w = world();
    routeJobs(w, "failure");
    assert.equal(await check(w), "reported");
    const before = cause(w).body;
    removePendingLabel(w, false);
    assert.equal(await check(w), "reported");
    assert.ok(w.issues.main.labels.includes("pending"));
    assert.equal(cause(w).body, before);
  });

  it("leaves Core's own report of this run as it is", async () => {
    const w = world();
    await stop(w, gitFailed, url);
    const before = cause(w).body;
    routeJobs(w, "failure", `${limitLine}\n`);
    assert.equal(await check(w), "left");
    assert.equal(cause(w).body, before);
    assert.equal(cause(w).code, "STAGE_GIT_FAILED");
    assert.deepEqual(w.logs, ["acme/app#1: Nibfin's stop stands; left as is"]);
  });

  it("writes nothing for a closed or unscoped Issue", async () => {
    for (const w of [world(["scope"], "closed"), world([])]) {
      assert.equal(await check(w), "left");
      assert.deepEqual(writes(w), []);
      assert.deepEqual(w.logs, [
        "acme/app#1: closed or not scoped; the run needs no report",
      ]);
    }
    const request = world(["request"]);
    routeJobs(request, "failure");
    assert.equal(await check(request), "reported");
  });
});

describe("checkEndedRun with a newer run", () => {
  const queued = (id: number, title: string, status = "queued") => ({
    id,
    status,
    display_title: title,
  });

  it("leaves the Issue to a newer stage run", async () => {
    const w = world();
    w.runner.runs = [queued(901, "Nibfin · acme/app#1 · review", "pending")];
    assert.equal(await check(w), "left");
    assert.deepEqual(writes(w), []);
    assert.deepEqual(w.logs, ["acme/app#1: a newer run of the Issue waits; left to it"]);
  });

  it("does not count a queued route run after a failed stage", async () => {
    const w = world();
    w.runner.runs = [queued(901, "Nibfin · acme/app#1 · route")];
    routeJobs(w, "failure");
    assert.equal(await check(w), "reported");
  });

  it("counts a queued route run after a failed route run", async () => {
    // A route Job killed after `retry` removed `pending` and dispatched the route.
    const w = world();
    await stop(w);
    removePendingLabel(w, true);
    w.runner.runs = [queued(901, "Nibfin · acme/app#1 · route")];
    assert.equal(await check(w, "route"), "left");
  });

  it("ignores other Issues, repositories and non-stage titles", async () => {
    const w = world();
    w.runner.runs = [
      queued(900, "Nibfin · acme/app#1 · deliver"),
      queued(901, "Nibfin · acme/app#2 · deliver"),
      queued(902, "Nibfin · acme/other#1 · deliver"),
      queued(903, "Nibfin · acme/app#1 · wake"),
      queued(904, "Nibfin · acme/app#1 · e2e notify"),
      queued(905, "Nibfin · acme/app#1 · runner request"),
      queued(906, "Nibfin · acme/app@main · route"),
    ];
    routeJobs(w, "failure");
    assert.equal(await check(w, "route"), "reported");
  });
});

describe("checkEndedRun while pending stands", () => {
  it("leaves a route-held repair resumable and dispatches nothing", async () => {
    for (const action of ["retry", "wait", "rerun", "agent", undefined] as const) {
      const w = world();
      await stop(w);
      if (action !== undefined) {
        await recordRepair(w, action);
      }
      const before = cause(w).body;
      const written = writes(w).length;
      routeJobs(w, "failure", `${limitLine}\n`);
      assert.equal(await check(w, "route"), "left", action);
      assert.equal(cause(w).body, before);
      assert.deepEqual(writes(w).slice(written), []);
      assert.deepEqual(w.runner.dispatched, []);
      freshReads(w.issues.github.client);
      const need = await readRepairNeed(w.issues.github.client, issue);
      assert.equal(need?.kind, action === undefined ? "new" : "resume", action);
    }
  });

  it("ends a repair agent Job's stop with JOB_FAILED (R4.50)", async () => {
    const w = world();
    await stop(w);
    await recordRepair(w, "agent");
    routeJobs(w, "cancelled");
    assert.equal(await check(w, "repair", "cancelled"), "reported");
    const { code, fromRepair, body } = cause(w);
    assert.equal(code, "JOB_FAILED");
    assert.equal(fromRepair, true);
    assert.ok(body.includes("The `repair` Job ended as `cancelled`"));
    assert.ok(!body.includes(amendmentNote));
  });

  it("keeps JOB_FAILED and the amendment note for a rate-limited repair", async () => {
    const w = world();
    await stop(w);
    await recordRepair(w, "amend");
    routeJobs(w, "failure", `${limitLine}\n`);
    w.issues.github.routes.set(rateLimitRoute, rateLimitAnswer({ core: 0 }));
    const before = w.issues.github.calls.length;
    assert.equal(await check(w, "repair"), "reported");
    const { code, body } = cause(w);
    assert.equal(code, "JOB_FAILED");
    assert.ok(body.includes("The `repair` Job ended as `failure`"));
    assert.ok(body.includes(amendmentNote));
    const paths = w.issues.github.calls.slice(before).map((call) => call.path);
    assert.ok(!paths.some((path) => path.includes("/jobs") || path === "/rate_limit"));
  });
});
