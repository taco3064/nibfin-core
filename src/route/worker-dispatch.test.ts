import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fakeGitHub, rejection } from "../github/fake-github.test.ts";
import { fakeIssue, fakeIssues } from "../stages/fake-job.test.ts";
import {
  fakeHost,
  mergeSha,
  socketPath,
  workerRoute,
} from "../stages/fake-worker.test.ts";
import type { HostAnswer } from "../stages/host-socket.ts";
import {
  dispatchRoute,
  dispatchStage,
  planDispatch,
  repairDispatcher,
  type WorkerScope,
} from "./dispatch.ts";
import { stopUndelivered } from "./undelivered.ts";

const repo = { owner: "acme", repo: "app" };
type UndeliveredState = Parameters<typeof stopUndelivered>[2];
const ann = { id: 7, login: "ann" };
const bob = { id: 8, login: "bob" };
const title = "Add the widget";

function scopeOf(
  job: Record<string, unknown> = {},
  answer?: (body: Record<string, unknown>) => HostAnswer,
) {
  const github = fakeGitHub();
  const host = fakeHost(answer);
  const logs: string[] = [];
  const scope: WorkerScope = {
    kind: "worker",
    client: github.client,
    socket: socketPath,
    job: workerRoute(job).job,
    log: (line) => logs.push(line),
    post: host.post,
  };
  return { github, host, logs, scope };
}

describe("dispatchStage under the Worker route", () => {
  it("sends the stage to the first Assignee only, reading nothing", async () => {
    const t = scopeOf();
    const route = {
      stage: "deliver" as const,
      reason: "ci-failure" as const,
      assignees: [ann, bob],
    };
    assert.equal(await dispatchStage(t.scope, repo, 1, route, title), true);
    assert.deepEqual(t.host.wakes, [
      {
        repo: "acme/app",
        issue: 1,
        stage: "deliver",
        reason: "ci-failure",
        assignee: 7,
        title,
      },
    ]);
    assert.deepEqual(t.github.calls, []);
  });

  it("leaves out a title no job keeps, and dispatches all the same", async () => {
    const route = { stage: "shape" as const, reason: null, assignees: [ann] };
    for (const unusable of ["", "  ", "x".repeat(257)]) {
      const t = scopeOf();
      assert.equal(await dispatchStage(t.scope, repo, 1, route, unusable), true);
      await repairDispatcher(t.scope, repo, 1, [ann], unusable).dispatch(7);
      assert.deepEqual(t.host.wakes, [
        { repo: "acme/app", issue: 1, stage: "shape", assignee: 7 },
        { repo: "acme/app", issue: 1, stage: "repair", assignee: 7 },
      ]);
    }
    const longest = scopeOf();
    await dispatchStage(longest.scope, repo, 1, route, "x".repeat(256));
    assert.equal(longest.host.wakes[0].title, "x".repeat(256));
  });

  it("dispatches nothing without an Assignee", async () => {
    const t = scopeOf();
    const route = { stage: "shape" as const, reason: null, assignees: [] };
    assert.deepEqual(planDispatch(t.scope, repo, 1, route), { kind: "none" });
    assert.equal(await dispatchStage(t.scope, repo, 1, route, title), false);
    assert.deepEqual(t.host.wakes, []);
    assert.deepEqual(t.logs, [
      "acme/app#1: no Assignee; nothing dispatched",
      "acme/app#1: no Assignee; nothing dispatched",
    ]);
  });

  it("is false and writes nothing for an Assignee it does not serve", async () => {
    const t = scopeOf({}, () => ({
      status: 200,
      body: { state: "ignored", code: "ASSIGNEE_NOT_SERVED" },
    }));
    const route = { stage: "shape" as const, reason: null, assignees: [ann] };
    assert.equal(await dispatchStage(t.scope, repo, 1, route, title), false);
    assert.match(t.logs[0], /does not serve this Assignee \(ASSIGNEE_NOT_SERVED\)/);
    assert.deepEqual(t.github.writes(), []);
  });

  it("is true for a merged job", async () => {
    const t = scopeOf({}, () => ({ status: 202, body: { state: "merged", id: "j-9" } }));
    const route = { stage: "review" as const, reason: null, assignees: [ann] };
    assert.equal(await dispatchStage(t.scope, repo, 1, route, title), true);
    assert.deepEqual(t.logs, [
      "Sent acme/app#1 · review to the Worker: merged as job j-9",
    ]);
  });

  it("fails with the host's or the Worker's code otherwise", async () => {
    const answers: Array<[HostAnswer, string]> = [
      [
        { status: 403, body: { code: "HOST_WAKE_OUT_OF_SCOPE" } },
        "HOST_WAKE_OUT_OF_SCOPE",
      ],
      [{ status: 404, body: { code: "NOT_FOUND" } }, "NOT_FOUND"],
      [{ status: 200, body: { state: "done" } }, "HOST_SOCKET_ANSWER_INVALID"],
      [{ status: 502, body: null }, "HOST_SOCKET_ANSWER_INVALID"],
    ];
    for (const [answer, code] of answers) {
      const t = scopeOf({}, () => answer);
      const route = { stage: "shape" as const, reason: null, assignees: [ann] };
      const error = await rejection(dispatchStage(t.scope, repo, 1, route, title));
      assert.equal((error as { code: string }).code, code);
    }
  });

  it("passes the job's commit signal on to finish of its own Issue only", async () => {
    const finish = { stage: "finish" as const, reason: null, assignees: [ann] };
    const signal = `commit:${mergeSha}`;
    const own = scopeOf({ reason: signal });
    await dispatchStage(own.scope, repo, 1, finish, title);
    await dispatchStage(own.scope, repo, 2, finish, title);
    await dispatchStage(own.scope, { owner: "acme", repo: "lib" }, 1, finish, title);
    await dispatchStage(own.scope, repo, 1, { ...finish, stage: "review" }, title);
    assert.deepEqual(
      own.host.wakes.map((wake) => wake.reason),
      [signal, undefined, undefined, undefined],
    );
    const plain = scopeOf({ reason: "ci-failure" });
    await dispatchStage(plain.scope, repo, 1, finish, title);
    assert.equal(plain.host.wakes[0].reason, undefined);
  });
});

describe("dispatchRoute under the Worker route", () => {
  it("wakes an Issue, in another repository too", async () => {
    const t = scopeOf();
    await dispatchRoute(t.scope, { owner: "acme", repo: "lib" }, { issue: 4 });
    await dispatchRoute(t.scope, repo, { issue: 2 }, `commit:${mergeSha}`);
    assert.deepEqual(t.host.wakes, [
      { repo: "acme/lib", issue: 4, stage: "route" },
      { repo: "acme/app", issue: 2, stage: "route", reason: `commit:${mergeSha}` },
    ]);
  });

  it("skips a repository this Worker does not handle", async () => {
    const t = scopeOf({}, () => ({ status: 404, body: { code: "REPO_NOT_REGISTERED" } }));
    await dispatchRoute(t.scope, { owner: "other", repo: "lib" }, { issue: 4 });
    assert.deepEqual(t.logs, [
      "other/lib#4 · route: other/lib is not handled by this Worker; skipped",
    ]);
  });
});

describe("repairDispatcher under the Worker route", () => {
  it("plans and dispatches through the Worker, reading nothing", async () => {
    const t = scopeOf();
    const dispatcher = repairDispatcher(t.scope, repo, 1, [ann, bob], title);
    assert.deepEqual(dispatcher.plan(), { kind: "ready", assignee: 7 });
    await dispatcher.dispatch(7);
    assert.deepEqual(t.host.wakes, [
      { repo: "acme/app", issue: 1, stage: "repair", assignee: 7, title },
    ]);
    assert.deepEqual(t.github.calls, []);
  });
});

describe("stopUndelivered under the Worker route", () => {
  const blocked = {
    stage: "ineligible" as const,
    reason: "blocked" as const,
    blockers: [{
      owner: "acme",
      repo: "app",
      number: 9,
      state: "closed" as const,
      labels: [],
      url: "https://github.com/acme/app/issues/9",
    }],
  };

  it("writes the stop from the Issue's job that names its first Assignee", async () => {
    const issues = fakeIssues(fakeIssue({ labels: ["scope", "shaped"] }));
    const t = scopeOf({ assignee: 7 });
    const scope = { ...t.scope, client: issues.github.client };
    const ref = { ...repo, number: 1 };
    const state = { stage: blocked, assignees: [ann, bob] } as UndeliveredState;
    assert.equal(await stopUndelivered(scope, ref, state, "job x"), true);
    assert.equal(issues.marked("pending").length, 1);
    assert.deepEqual(t.host.wakes, []);
  });

  it("hands the stop to a route job for the first Assignee otherwise", async () => {
    const jobs = [{}, { assignee: 8 }, { assignee: null }, { issue: 2, assignee: 7 }];
    for (const job of jobs) {
      const issues = fakeIssues(fakeIssue({ labels: ["scope", "shaped"] }));
      const t = scopeOf(job);
      const scope = { ...t.scope, client: issues.github.client };
      const ref = { ...repo, number: 1 };
      const state = { stage: blocked, assignees: [ann, bob] } as UndeliveredState;
      assert.equal(await stopUndelivered(scope, ref, state, "job x"), true);
      assert.deepEqual(issues.github.writes(), []);
      assert.deepEqual(t.host.wakes, [
        { repo: "acme/app", issue: 1, stage: "route", assignee: 7 },
      ]);
      assert.match(t.logs[0], /the stop is left to a route job for the first Assignee/);
    }
  });

  it("writes nothing when the Worker does not serve the first Assignee", async () => {
    const issues = fakeIssues(fakeIssue({ labels: ["scope", "shaped"] }));
    const t = scopeOf({}, () => ({
      status: 200,
      body: { state: "ignored", code: "ASSIGNEE_NOT_SERVED" },
    }));
    const scope = { ...t.scope, client: issues.github.client };
    const ref = { ...repo, number: 1 };
    const state = { stage: blocked, assignees: [ann] } as UndeliveredState;
    assert.equal(await stopUndelivered(scope, ref, state, "job x"), true);
    assert.deepEqual(issues.github.writes(), []);
    assert.match(t.logs[1], /does not serve this Assignee/);
  });

  it("only logs for an Issue without an Assignee", async () => {
    const issues = fakeIssues(fakeIssue({ labels: ["scope", "shaped"] }));
    const t = scopeOf();
    const scope = { ...t.scope, client: issues.github.client };
    const ref = { ...repo, number: 1 };
    const state = { stage: blocked, assignees: [] } as UndeliveredState;
    assert.equal(await stopUndelivered(scope, ref, state, "job x"), true);
    assert.deepEqual(issues.github.writes(), []);
    assert.match(t.logs[0], /no Assignee, so nothing is written/);
    assert.deepEqual(t.host.wakes, []);
  });
});
