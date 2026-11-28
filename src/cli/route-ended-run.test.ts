import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  failure,
  fakeToken,
  paged,
  rateLimitAnswer,
  rateLimitRoute,
} from "../github/fake-github.test.ts";
import { freshReads, upsertMarkedComment } from "../github/index.ts";
import { fakeRunner, type FakeWorkflowRun } from "../route/fake-runner.test.ts";
import { requestPerson, StageError } from "../stages/index.ts";
import {
  fakeIssue,
  type FakeIssue,
  fakeIssues,
  unlabel,
} from "../stages/fake-job.test.ts";
import { JobFailedError, readPendingCause } from "../stages/pending.ts";
import {
  formatRepairRecord,
  parseRepairRecord,
  pendingDigest,
  type RepairAction,
  type RepairStatus,
} from "../stages/repair-record.ts";
import { capture } from "./fake-io.test.ts";
import type { RunDeps } from "./run.ts";

const env: NodeJS.ProcessEnv = {
  NIBFIN_GITHUB_TOKEN: fakeToken,
  NIBFIN_RUN_REPO: "acme/runner",
  NIBFIN_RUN_ID: "900",
};
const issue = { owner: "acme", repo: "app", number: 1 };
const shared = ".github/workflows/nibfin-shared-runner.yml";
const endedId = 800;
const endedUrl = `https://github.com/acme/runner/actions/runs/${endedId}`;
const otherUrl = "https://github.com/acme/runner/actions/runs/700";
const check = ["route", "--repo", "acme/app", "--issue", "1", "--ended-run", "800"];
const created = "2026-11-27T16:45:00Z";
const instant = {
  now: () => Date.parse("2026-11-27T12:00:00Z"),
  sleep: () => Promise.resolve(),
  jobStart: Date.parse("2026-11-27T12:00:00Z"),
};
const recordText = { category: "x", reason: "x", evidence: "x", done: "x", advice: "x" };
const noStage = () => Promise.reject(new Error("no stage runs in a route run"));

interface Ended {
  stage?: string;
  conclusion?: string | null;
  status?: string;
  attempt?: number;
  title?: string;
  path?: string;
  /** The logs of its failed jobs, one job each. */
  logs?: string[];
}

/** An Issue (`overrides`) on a fake GitHub with the execution repository. */
function world(overrides: Partial<FakeIssue> = {}) {
  const issues = fakeIssues(fakeIssue(overrides));
  const runner = fakeRunner(issues.github);
  const sleeps: number[] = [];
  const deps: RunDeps = {
    env,
    connect: () => Promise.resolve(issues.github.client),
    stages: {
      scope: noStage,
      shape: noStage,
      deliver: noStage,
      review: noStage,
      repair: noStage,
      finish: noStage,
    },
    clock: {
      ...instant,
      sleep: (ms) => {
        sleeps.push(ms);
        return Promise.resolve();
      },
    },
  };
  const run = () => {
    freshReads(issues.github.client);
    return capture([...check], deps);
  };
  return { issues, runner, deps, run, sleeps };
}

type World = ReturnType<typeof world>;

/** Run 800 of the execution repository, ended as `ended` says (a failed deliver). */
function endRun(t: World, ended: Ended = {}): FakeWorkflowRun {
  const stage = ended.stage ?? "deliver";
  const listed: FakeWorkflowRun = {
    id: endedId,
    status: ended.status ?? "completed",
    display_title: ended.title ?? `Nibfin · acme/app#1 · ${stage}`,
    path: ended.path ?? shared,
    run_attempt: ended.attempt ?? 1,
  };
  t.runner.runs.push(listed);
  const { routes } = t.issues.github;
  routes.set(`GET /repos/acme/runner/actions/runs/${endedId}`, {
    data: {
      ...listed,
      conclusion: ended.conclusion === undefined ? "failure" : ended.conclusion,
      created_at: created,
    },
  });
  const logs = ended.logs ?? ["Error: Process completed with exit code 1."];
  routes.set(
    `GET /repos/acme/runner/actions/runs/${endedId}/jobs`,
    paged(
      [
        { id: 1, name: "setup", status: "completed", conclusion: "success" },
        ...logs.map((_, index) => ({
          id: 10 + index,
          name: `job ${index}`,
          status: "completed",
          conclusion: "failure",
        })),
      ].map((job) => ({ ...job, html_url: null })),
      "jobs",
    ),
  );
  logs.forEach((text, index) => {
    routes.set(`GET /repos/acme/runner/actions/jobs/${10 + index}/logs`, { data: text });
  });
  return listed;
}

/** A newer run of the execution repository. */
function addRun(t: World, run: FakeWorkflowRun) {
  t.runner.runs.push({ path: shared, run_attempt: 1, ...run });
}

/** Writes Nibfin's repair record for the current `pending` comment. */
async function recordRepair(
  t: World,
  action: RepairAction,
  status: RepairStatus = "repairing",
  reset?: string,
) {
  const [pending] = t.issues.marked("pending");
  const state = {
    for: pendingDigest(pending.body),
    status,
    action,
    handled: ["STAGE_GIT_FAILED"],
    reset,
  };
  await upsertMarkedComment(
    t.issues.github.client,
    issue,
    "repair",
    formatRepairRecord(state, recordText),
  );
}

/** Reports run 800 as `job-failed` would have. */
function reported(t: World) {
  return requestPerson(
    t.issues.github.client,
    issue,
    new JobFailedError("deliver"),
    endedUrl,
  );
}

/** Stops the Issue on `error` in run `url`, as an earlier report did. */
async function stop(t: World, error: unknown, url = otherUrl) {
  await requestPerson(t.issues.github.client, issue, error, url);
}

const gitFailed = () => new StageError("STAGE_GIT_FAILED", "git failed");
const pendingBody = (t: World) => t.issues.marked("pending")[0]?.body;

describe("nibfin route --ended-run reports a run nothing reported", () => {
  it("adds pending with JOB_FAILED and the conclusion", async () => {
    for (const conclusion of ["failure", "timed_out", "cancelled", "stale"]) {
      const t = world();
      endRun(t, { conclusion });
      const result = await t.run();
      assert.equal(result.code, 0);
      const body = pendingBody(t);
      const cause = readPendingCause(body);
      assert.equal(cause.code, "JOB_FAILED");
      assert.equal(cause.run, endedUrl);
      assert.equal(cause.temporary, false);
      assert.ok(body.includes(`The \`deliver\` run ended as \`${conclusion}\` without`));
      assert.ok(t.issues.main.labels.includes("pending"));
      assert.deepEqual(t.runner.dispatched, []);
      assert.match(result.stdout, /Added pending to acme\/app#1 for run 800\n$/);
    }
  });

  it("adds GITHUB_RATE_LIMITED with the reset while the limit is exhausted", async () => {
    const t = world();
    endRun(t, { logs: ["ok", "##[error]API rate limit exceeded for user ID 42."] });
    t.issues.github.routes.set(rateLimitRoute, rateLimitAnswer({ core: 0 }, 1795887900));
    const result = await t.run();
    assert.equal(result.code, 0);
    const body = pendingBody(t);
    const cause = readPendingCause(body);
    assert.equal(cause.code, "GITHUB_RATE_LIMITED");
    assert.equal(cause.temporary, true);
    assert.ok(body.includes("it resets at `2026-11-28T17:45:00.000Z`"));
  });

  it("adds GITHUB_RATE_LIMITED from the log alone after the reset", async () => {
    const t = world();
    const core =
      "nibfin: GITHUB_READ_FAILED: read failed (HTTP 403, rate limited (primary))";
    endRun(t, { conclusion: "timed_out", logs: [core] });
    await t.run();
    const body = pendingBody(t);
    assert.equal(readPendingCause(body).code, "GITHUB_RATE_LIMITED");
    assert.ok(body.includes("which has reset since"));
  });

  it("keeps JOB_FAILED for a log without the limit or without a log", async () => {
    const t = world();
    endRun(t, { logs: ["Error: pull access denied"] });
    t.issues.github.routes.delete("GET /repos/acme/runner/actions/jobs/10/logs");
    t.issues.github.routes.set(rateLimitRoute, rateLimitAnswer({ core: 0 }));
    await t.run();
    assert.equal(readPendingCause(pendingBody(t)).code, "JOB_FAILED");
  });

  it("names the limit of a startup failure only while it is exhausted", async () => {
    const limited = world();
    endRun(limited, { conclusion: "startup_failure", logs: [] });
    limited.issues.github.routes.set(rateLimitRoute, rateLimitAnswer({ graphql: 0 }));
    await limited.run();
    const body = pendingBody(limited);
    assert.equal(readPendingCause(body).code, "GITHUB_RATE_LIMITED");
    assert.ok(body.includes("GitHub `graphql` rate limit was exhausted"));
    const plain = world();
    endRun(plain, { conclusion: "startup_failure", logs: [] });
    await plain.run();
    assert.equal(readPendingCause(pendingBody(plain)).code, "JOB_FAILED");
  });

  it("only adds the label after a crash between the comment and the label", async () => {
    const t = world();
    endRun(t);
    await reported(t);
    const before = pendingBody(t);
    t.issues.main.labels.splice(t.issues.main.labels.indexOf("pending"), 1);
    const result = await t.run();
    assert.equal(result.code, 0);
    assert.equal(pendingBody(t), before);
    assert.ok(t.issues.main.labels.includes("pending"));
  });

  it("reports an ended repair run under an agent record (R4.50)", async () => {
    const t = world({ labels: ["scope"] });
    await stop(t, gitFailed());
    await recordRepair(t, "agent");
    endRun(t, { stage: "repair", conclusion: "cancelled" });
    const result = await t.run();
    assert.equal(result.code, 0);
    const cause = readPendingCause(pendingBody(t));
    assert.equal(cause.code, "JOB_FAILED");
    assert.equal(cause.run, endedUrl);
    assert.equal(cause.fromRepair, true);
    assert.deepEqual(t.runner.dispatched, []);
  });

  it("names a partial amendment of an ended repair run (amend record)", async () => {
    const t = world();
    await stop(t, gitFailed());
    await recordRepair(t, "amend");
    endRun(t, { stage: "repair", conclusion: "timed_out" });
    await t.run();
    const body = pendingBody(t);
    assert.ok(body.includes("ended as `timed_out` without a report"));
    assert.ok(body.includes("- Stage: `repair`"));
  });

  it("sets pending on the Issue when the check fails", async () => {
    const t = world();
    endRun(t);
    t.issues.github.routes.set(
      `GET /repos/acme/runner/actions/runs/${endedId}`,
      failure(500),
    );
    const result = await t.run();
    assert.equal(result.code, 1);
    assert.match(result.stderr, /^nibfin: GITHUB_READ_FAILED: read run 800 of acme\//);
    assert.equal(readPendingCause(pendingBody(t)).code, "GITHUB_READ_FAILED");
  });
});

describe("nibfin route --ended-run writes nothing", () => {
  /** Runs the check and asserts it wrote nothing and logged `line` last. */
  async function nothing(t: World, line: string | RegExp) {
    const writes = t.issues.github.writes().length;
    const result = await t.run();
    assert.equal(result.code, 0);
    assert.equal(t.issues.github.writes().length, writes);
    assert.deepEqual(t.runner.dispatched, []);
    const last = result.stdout.trimEnd().split("\n").at(-1)!;
    if (typeof line === "string") {
      assert.equal(last, line);
    } else {
      assert.match(last, line);
    }
  }

  it("for a run that is not a shared-runner run of the Issue", async () => {
    const ignored =
      "acme/app#1: run 800 is not a shared-runner run of this Issue; ignored";
    for (const ended of [
      { path: ".github/workflows/nibfin-events.yml" },
      { title: "Nibfin · acme/app#2 · deliver" },
      { title: "Nibfin · acme/lib#1 · deliver" },
      { title: "Nibfin · acme/app#1 · route after 700" },
    ]) {
      const t = world();
      endRun(t, ended);
      await nothing(t, ignored);
    }
  });

  it("for a closed or unscoped Issue", async () => {
    const reason = "acme/app#1: closed or not scoped; run 800 needs no report";
    const closed = world({ state: "closed" });
    endRun(closed);
    await nothing(closed, reason);
    const unscoped = world({ labels: [] });
    endRun(unscoped);
    await nothing(unscoped, reason);
  });

  it("for a run that has not completed or did not fail", async () => {
    const reason = "acme/app#1: run 800 has not failed; nothing to do";
    for (const ended of [
      { status: "in_progress", conclusion: null },
      { conclusion: "success" },
      { conclusion: "action_required" },
    ]) {
      const t = world();
      endRun(t, ended);
      await nothing(t, reason);
    }
  });

  it("for a run a newer stage run or attempt supersedes", async () => {
    const reason = "acme/app#1: a newer run supersedes run 800; nothing to do";
    const newer: FakeWorkflowRun[] = [
      { id: 801, status: "queued", display_title: "Nibfin · acme/app#1 · deliver" },
      { id: 802, status: "completed", display_title: "Nibfin · acme/app#1 · review" },
      { id: endedId, status: "queued", display_title: "x", run_attempt: 2 },
    ];
    for (const run of newer) {
      const t = world();
      const ended = endRun(t);
      if (run.id === endedId) {
        // A re-run attempt of the same run.
        ended.run_attempt = 2;
        ended.status = "queued";
      } else {
        addRun(t, run);
      }
      await nothing(t, reason);
    }
    // For an ended route run, a newer route run supersedes it too.
    const t = world();
    endRun(t, { stage: "route" });
    const route = "Nibfin · acme/app#1 · route";
    addRun(t, { id: 801, status: "completed", display_title: route });
    await nothing(t, reason);
  });

  it("for a stop a person already acted on", async () => {
    const t = world();
    endRun(t);
    await reported(t);
    t.issues.main.labels.splice(t.issues.main.labels.indexOf("pending"), 1);
    unlabel(t.issues.main, "pending");
    await nothing(
      t,
      "acme/app#1: run 800 was reported and pending removed since; done",
    );
  });

  it("for a reported run whose stop stands", async () => {
    const t = world();
    endRun(t);
    await reported(t);
    await nothing(t, "acme/app#1: run 800 is already reported; left as it is");
  });

  it("for a stage run under another standing stop", async () => {
    const t = world();
    endRun(t);
    await stop(t, gitFailed());
    await nothing(t, "acme/app#1: run 800 is already reported; left as it is");
    assert.equal(readPendingCause(pendingBody(t)).code, "STAGE_GIT_FAILED");
  });
});

describe("nibfin route --ended-run counts only the Issue's own newer stage runs", () => {
  it("ignores other workflows, other Issues, this run and newer route runs", async () => {
    const t = world();
    endRun(t);
    const runs: FakeWorkflowRun[] = [
      { id: 801, status: "completed", display_title: "Nibfin · acme/app#1 · wake" },
      { id: 802, status: "completed", display_title: "Nibfin · acme/app#1 · e2e notify" },
      { id: 803, status: "queued", display_title: "Nibfin · acme/app · runner request" },
      { id: 804, status: "queued", display_title: "Nibfin · acme/app#2 · deliver" },
      { id: 805, status: "completed", display_title: "Nibfin · acme/app#1 · route" },
      {
        id: 806,
        status: "queued",
        display_title: "Nibfin · acme/app#1 · deliver",
        path: ".github/workflows/nibfin-events.yml",
      },
      { id: 900, status: "in_progress", display_title: "Nibfin · acme/app#1 · deliver" },
      { id: 700, status: "completed", display_title: "Nibfin · acme/app#1 · deliver" },
    ];
    runs.forEach((run) => addRun(t, run));
    const result = await t.run();
    assert.equal(result.code, 0);
    assert.equal(readPendingCause(pendingBody(t)).code, "JOB_FAILED");
    const list = t.issues.github.calls.find(
      (call) =>
        call.path === "/repos/acme/runner/actions/runs" && call.query.has("created"),
    );
    assert.equal(list?.query.get("created"), `>=${created}`);
  });
});

describe("nibfin route --ended-run continues a repair a killed route run held", () => {
  /** An Issue stopped on a temporary failure, then its route run 800 killed. */
  async function killed(action?: RepairAction, status?: RepairStatus, reset?: string) {
    const t = world();
    await stop(t, gitFailed());
    if (action !== undefined) {
      await recordRepair(t, action, status, reset);
    }
    endRun(t, { stage: "route", conclusion: "cancelled" });
    return t;
  }

  /** The record still covers the cause comment, which the check left as it was. */
  function stillCovered(t: World, before: string) {
    assert.equal(pendingBody(t), before);
    const record = parseRepairRecord(t.issues.marked("repair")[0].body);
    assert.equal(record?.for, pendingDigest(before));
  }

  const shape = {
    stage: "shape",
    repo: "acme/app",
    issue: "1",
    reason: "",
    assignee: "5",
  };

  it("releases a retry and dispatches the Issue once more", async () => {
    const t = await killed("retry");
    const before = pendingBody(t);
    const result = await t.run();
    assert.equal(result.code, 0);
    assert.ok(!t.issues.main.labels.includes("pending"));
    assert.deepEqual(t.runner.dispatched, [shape]);
    const lines = result.stdout.split("\n");
    assert.ok(
      lines.includes(
        "acme/app#1: run 800 ended while the repair stage had work; continuing",
      ),
    );
    assert.ok(lines.includes("acme/app#1: repair: resuming retry"));
    stillCovered(t, before);
  });

  it("waits for the rest of a usage-limit wait, then releases", async () => {
    const t = await killed("wait", "repairing", "2026-11-27T12:30:00Z");
    const before = pendingBody(t);
    const result = await t.run();
    assert.equal(result.code, 0);
    assert.deepEqual(t.sleeps, [31 * 60 * 1000]);
    assert.ok(!t.issues.main.labels.includes("pending"));
    assert.deepEqual(t.runner.dispatched, [shape]);
    stillCovered(t, before);
  });

  it("releases a rerun once CI completed", async () => {
    const t = await killed("rerun");
    const before = pendingBody(t);
    await t.run();
    assert.ok(!t.issues.main.labels.includes("pending"));
    assert.deepEqual(t.runner.dispatched, [shape]);
    stillCovered(t, before);
  });

  it("decides a stop the repair stage had not decided yet", async () => {
    const t = await killed();
    const before = pendingBody(t);
    const result = await t.run();
    assert.equal(result.code, 0);
    assert.ok(result.stdout.includes("acme/app#1: repair (new)\n"));
    assert.ok(!t.issues.main.labels.includes("pending"));
    assert.deepEqual(t.runner.dispatched, [shape]);
    stillCovered(t, before);
  });

  it("ends a repair agent Job that left no result (R4.50)", async () => {
    const t = await killed("agent");
    const result = await t.run();
    assert.equal(result.code, 1);
    const cause = readPendingCause(pendingBody(t));
    assert.equal(cause.code, "STAGE_REPAIR_ENDED");
    assert.equal(cause.fromRepair, true);
    assert.ok(t.issues.main.labels.includes("pending"));
  });

  it("writes nothing for a finished record or a stop of the repair itself", async () => {
    const done = await killed("advice", "needs-person");
    const before = pendingBody(done);
    const writes = done.issues.github.writes().length;
    const result = await done.run();
    assert.equal(result.code, 0);
    assert.equal(pendingBody(done), before);
    assert.equal(done.issues.github.writes().length, writes);
    assert.match(result.stdout, /run 800 is already reported; left as it is\n$/);
    const own = world();
    await requestPerson(own.issues.github.client, issue, gitFailed(), otherUrl, "repair");
    endRun(own, { stage: "route", conclusion: "failure" });
    const ownWrites = own.issues.github.writes().length;
    await own.run();
    assert.equal(own.issues.github.writes().length, ownWrites);
  });
});

describe("nibfin route --ended-run input", () => {
  for (const [name, args, message] of [
    [
      "without --issue",
      ["route", "--repo", "acme/app", "--sha", "abc1234", "--ended-run", "800"],
      "--ended-run needs --issue",
    ],
    [
      "with a value that is not a run id",
      ["route", "--repo", "acme/app", "--issue", "1", "--ended-run", "x"],
      "--ended-run must be a positive integer",
    ],
  ] as const) {
    it(`rejects ${name} without a GitHub call`, async () => {
      const t = world();
      const result = await capture([...args], t.deps);
      assert.equal(result.code, 1);
      assert.equal(result.stderr, `nibfin: STAGE_INPUT_INVALID: ${message}\n`);
      assert.deepEqual(t.issues.github.calls, []);
    });
  }
});
