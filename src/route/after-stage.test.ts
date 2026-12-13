import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { rejection } from "../github/fake-github.test.ts";
import { NoProgressError, type NextActionRecord } from "../stages/index.ts";
import { deliveryWorld } from "../stages/fake-delivery.test.ts";
import {
  agentResult,
  fakeIssue,
  type FakeIssue,
  fakeIssues,
  seedComment,
  shapeVersion,
} from "../stages/fake-job.test.ts";
import { fakeWorker } from "../stages/fake-worker.test.ts";
import { failedActionsCheck } from "../stages/fake-delivery.test.ts";
import {
  addPullComment,
  requireApprovals,
  reviewWorld,
} from "../stages/fake-review.test.ts";
import { readLiveDecision, saveChoice } from "../stages/choice.ts";
import {
  decide,
  issueRef,
  permissions,
  writeOptionsRecord,
} from "../stages/fake-choice.test.ts";
import { freshReads } from "../github/index.ts";
import { continueAfterStage, type FinishedStage } from "./after-stage.ts";

const repo = { owner: "acme", repo: "app" };
const title = "Add the widget";

function finished(
  stage: FinishedStage["stage"],
  reason: FinishedStage["reason"] = null,
): FinishedStage {
  return { repo, issue: 1, stage, reason };
}

function record(progressed: boolean, extra: Partial<NextActionRecord> = {}) {
  return { stage: null, reason: null, progressed, ...extra };
}

function plainRunner(overrides: Partial<FakeIssue>) {
  const issues = fakeIssues(fakeIssue(overrides));
  return { issues, runner: fakeWorker(issues.github.client) };
}

describe("continueAfterStage", () => {
  it("wakes downstream Issues first, then dispatches the route result", async () => {
    const world = await deliveryWorld();
    const runner = fakeWorker(world.issues.github.client);
    const wake = [
      { repo: "acme/lib", issue: 3 },
      { repo: "acme/app", issue: 4 },
    ];
    await continueAfterStage(runner.scope, finished("review"), record(true, { wake }));
    assert.deepEqual(runner.wakes, [
      { repo: "acme/lib", issue: 3, stage: "route" },
      { repo: "acme/app", issue: 4, stage: "route" },
      { repo: "acme/app", issue: 1, stage: "deliver", assignee: 5, title },
    ]);
  });

  it("dispatches a closed Issue's wakes only, never its own route", async () => {
    const { issues, runner } = plainRunner({
      state: "closed",
      labels: ["scope", "shaped", "delivered"],
    });
    seedComment(issues, issues.main, "<!-- nibfin:delivered -->\nDelivered.");
    const wake = [{ repo: "acme/lib", issue: 3 }];
    // A wake-only redo writes nothing: the no-progress check never applies here.
    await continueAfterStage(runner.scope, finished("review"), record(false, { wake }));
    assert.deepEqual(runner.wakes, [
      { repo: "acme/lib", issue: 3, stage: "route" },
    ]);
    assert.deepEqual(runner.logs.at(-1), "acme/app#1 is closed; nothing more to route");
  });

  it("never re-routes the request after a Scope run, but dispatches wakes", async () => {
    const { issues, runner } = plainRunner({ labels: ["request"] });
    const wake = [{ repo: "acme/app", issue: 4 }];
    await continueAfterStage(runner.scope, finished("scope"), record(false, { wake }));
    assert.deepEqual(runner.wakes, [
      { repo: "acme/app", issue: 4, stage: "route" },
    ]);
    assert.deepEqual(
      runner.logs.at(-1),
      "acme/app#1: a Scope run never re-routes its own request",
    );
    assert.ok(!issues.main.labels.includes("pending"));
  });

  it("dispatches nothing when nothing should run", async () => {
    const { runner } = plainRunner({ labels: ["scope", "shaped", "pending"] });
    await continueAfterStage(runner.scope, finished("shape"), record(true));
    assert.deepEqual(runner.wakes, []);
    assert.deepEqual(runner.logs, ["acme/app#1: nothing to run now"]);
  });

  it("dispatches nothing without an Assignee", async () => {
    const { issues, runner } = plainRunner({ labels: ["scope"], assignees: [] });
    await continueAfterStage(runner.scope, finished("deliver"), record(true));
    assert.deepEqual(runner.wakes, []);
    assert.deepEqual(issues.github.writes(), []);
  });

  it("dispatches a route of several Assignees to the first, asking nobody", async () => {
    const assignees = [
      { id: 6, login: "other" },
      { id: 5, login: "taco" },
    ];
    const { issues, runner } = plainRunner({ labels: ["scope", "shaped"], assignees });
    await continueAfterStage(runner.scope, finished("deliver"), record(true));
    assert.deepEqual(runner.wakes, [
      { repo: "acme/app", issue: 1, stage: "deliver", assignee: 6, title },
    ]);
    assert.deepEqual(issues.github.writes(), []);
  });

  it("dispatches the same stage again after progress", async () => {
    const { runner } = plainRunner({ labels: ["scope"] });
    await continueAfterStage(runner.scope, finished("shape"), record(true));
    assert.equal(runner.wakes[0].stage, "shape");
  });

  it("dispatches another stage after no progress", async () => {
    const { runner } = plainRunner({ labels: ["scope"] });
    await continueAfterStage(runner.scope, finished("deliver"), record(false));
    assert.equal(runner.wakes[0].stage, "shape");
  });

  it("stops a Deliver review fix without a new head with no progress", async () => {
    const world = await reviewWorld();
    const body =
      `<!-- nibfin:review -->\nReviewed head: ${world.head}\n` +
      `Reviewed Shape: ${shapeVersion(world.issues)}\n\nFix it.`;
    addPullComment(world, 7, body);
    const runner = fakeWorker(world.issues.github.client);
    const error = await rejection(
      continueAfterStage(runner.scope, finished("deliver", "review"), record(false)),
    );
    assert.ok(error instanceof NoProgressError);
    assert.equal(error.code, "STAGE_NO_PROGRESS");
    assert.equal(error.temporary, false);
    assert.deepEqual(runner.wakes, []);
  });

  for (const progressed of [true, false]) {
    it(`dispatches nothing after a waiting review (${progressed})`, async () => {
      const world = await reviewWorld({
        steps: [() => agentResult({ outcome: "clean", reviewedHead: world.head })],
      });
      requireApprovals(world, 1);
      assert.equal(await world.review(), 0);
      // A rerun (a wake) finds the wait current and changes nothing.
      if (!progressed) {
        assert.equal(await world.review(), 0);
      }
      const next = world.next() as NextActionRecord;
      assert.deepEqual(next, record(progressed));
      const runner = fakeWorker(world.issues.github.client);
      await continueAfterStage(runner.scope, finished("review"), next);
      assert.deepEqual(runner.wakes, []);
      assert.deepEqual(runner.logs, ["acme/app#1: nothing to run now"]);
    });
  }

  it("stops a conflict fix without progress, marked temporary", async () => {
    const world = await reviewWorld();
    world.pull.mergeable = false;
    world.mergeable = false;
    const runner = fakeWorker(world.issues.github.client);
    const error = await rejection(
      continueAfterStage(runner.scope, finished("deliver", "conflict"), record(false)),
    );
    assert.ok(error instanceof NoProgressError);
    assert.equal(error.temporary, true);
    assert.match(error.message, /deliver \(conflict\).*computing mergeability/);
    assert.deepEqual(runner.wakes, []);
  });

  it("stops a review that could not merge yet, marked temporary", async () => {
    const world = await reviewWorld();
    const runner = fakeWorker(world.issues.github.client);
    const error = await rejection(
      continueAfterStage(runner.scope, finished("review"), record(false)),
    );
    assert.ok(error instanceof NoProgressError);
    assert.equal(error.temporary, true);
    assert.match(error.message, /computing mergeability/);
  });
});

describe("continueAfterStage after a Shape run that applied a choice (#779)", () => {
  async function choose(
    world: Awaited<ReturnType<typeof reviewWorld>>,
    status: "chosen" | "applied",
  ) {
    const { issues } = world;
    permissions(issues);
    await writeOptionsRecord(issues);
    decide(issues, 2);
    freshReads(issues.github.client);
    const live = await readLiveDecision(issues.github.client, issueRef);
    await saveChoice(issues.github.client, issueRef, live!, status);
  }

  it("dispatches the review an unchanged shaped Issue still needs", async () => {
    const world = await reviewWorld();
    await choose(world, "applied");
    const runner = fakeWorker(world.issues.github.client);
    await continueAfterStage(runner.scope, finished("shape"), record(true));
    assert.deepEqual(runner.wakes, [
      { repo: "acme/app", issue: 1, stage: "review", assignee: 5, title },
    ]);
  });

  it("dispatches the CI fix at ci-failed", async () => {
    const world = await reviewWorld();
    world.required = ["test"];
    world.checkRuns.set(world.head, [failedActionsCheck(1, "test")]);
    await choose(world, "applied");
    const runner = fakeWorker(world.issues.github.client);
    await continueAfterStage(runner.scope, finished("shape"), record(true));
    assert.deepEqual(runner.wakes, [
      {
        repo: "acme/app",
        issue: 1,
        stage: "deliver",
        reason: "ci-failure",
        assignee: 5,
        title,
      },
    ]);
  });

  it("dispatches Shape again for a choice still pending after progress", async () => {
    const world = await reviewWorld();
    await choose(world, "chosen");
    const runner = fakeWorker(world.issues.github.client);
    await continueAfterStage(runner.scope, finished("shape"), record(true));
    assert.deepEqual(runner.wakes, [
      { repo: "acme/app", issue: 1, stage: "shape", assignee: 5, title },
    ]);
  });
});
