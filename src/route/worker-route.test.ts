import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { capture } from "../cli/fake-io.test.ts";
import type { RunDeps } from "../cli/run.ts";
import { freshReads } from "../github/index.ts";
import { fakeHost, jobId, workerEnv } from "../stages/fake-worker.test.ts";
import type { HostAnswer } from "../stages/host-socket.ts";
import { fixedToken } from "../stages/job-token.ts";
import { type RedMain, redMain } from "./fake-red-main.test.ts";

const merge2 = "b".repeat(40);
const other = "c".repeat(40);
const noStage = () => Promise.reject(new Error("no stage runs in a route run"));

/** Drops every push run of `head`, as before GitHub created them or with no CD. */
function withoutRuns(red: RedMain, head: string) {
  const kept = red.world.pushRuns.filter(
    (run) => (run as { head_sha: string }).head_sha !== head,
  );
  red.world.pushRuns.splice(0, red.world.pushRuns.length, ...kept);
}

/** The activity list of `main`: these heads, newest first. */
function activity(red: RedMain, heads: string[]) {
  red.world.issues.github.routes.set("GET /repos/acme/app/activity", () => ({
    data: heads.map((after) => ({ after, activity_type: "push" })),
  }));
}

/**
 * Runs `nibfin route` under the Worker route for `job` on the red-main world, with a
 * recording job socket; the client carries the job's commit signal.
 */
async function workerRoute(
  red: RedMain,
  job: Record<string, unknown>,
  args: string[],
  answer?: (body: Record<string, unknown>) => HostAnswer,
) {
  const host = fakeHost(answer);
  const { client } = red.world.issues.github;
  freshReads(client);
  const deps: RunDeps = {
    env: workerEnv(job),
    connect: () => Promise.reject(new Error("the Actions connect is not used")),
    connectJob: (route) => {
      const seen = /^commit:(.+)$/.exec(route.job.reason ?? "")?.[1];
      Object.assign(client, {
        cd: seen === undefined
          ? { kind: "worker" }
          : { kind: "worker", seenCommit: seen },
      });
      return Promise.resolve({ client, tokens: fixedToken("ghs_job") });
    },
    post: host.post,
    stages: {
      scope: noStage,
      shape: noStage,
      deliver: noStage,
      review: noStage,
      repair: noStage,
      finish: noStage,
    },
  };
  const result = await capture(["route", "--repo", "acme/app", ...args], deps);
  return { ...result, out: result.stdout + result.stderr, wakes: host.wakes };
}

describe("nibfin route under the Worker route", () => {
  it("wakes the Issue of a merge commit with the commit signal", async () => {
    const red = await redMain();
    red.addIssue(2);
    red.merge(5, "nibfin/issue-2", merge2, {});
    activity(red, [merge2]);
    const result = await workerRoute(red, { issue: undefined, sha: merge2 }, [
      "--sha",
      merge2,
    ]);
    assert.equal(result.code, 0, result.out);
    assert.deepEqual(result.wakes, [
      { repo: "acme/app", issue: 2, stage: "route", reason: `commit:${merge2}` },
    ]);
    assert.deepEqual(red.runner.dispatched, []);
    assert.match(result.out, /Sent acme\/app#2 · route to the Worker: queued as job j-1/);
  });

  it("wakes without the signal an Issue whose newest merge is another", async () => {
    const red = await redMain();
    red.addIssue(2);
    red.merge(5, "nibfin/issue-2", merge2, {});
    red.merge(6, "nibfin/issue-2-cd-1", other, {});
    activity(red, [other, merge2]);
    const result = await workerRoute(red, { issue: undefined, sha: merge2 }, [
      "--sha",
      merge2,
    ]);
    assert.deepEqual(result.wakes, [{ repo: "acme/app", issue: 2, stage: "route" }]);
  });

  it("walks the waiters of a pushed commit that has no runs", async () => {
    const red = await redMain();
    activity(red, [other]);
    const result = await workerRoute(red, { issue: undefined, sha: other }, [
      "--sha",
      other,
    ]);
    assert.equal(result.code, 0, result.out);
    assert.match(result.out, /belongs to no Issue; nothing to route/);
    assert.match(result.out, /no Issue waits on it/);
    assert.deepEqual(result.wakes, []);
  });

  it("passes the commit signal on to finish when the merge has no CD", async () => {
    const red = await redMain();
    red.addIssue(2);
    red.merge(5, "nibfin/issue-2", merge2, {});
    withoutRuns(red, merge2);
    const result = await workerRoute(red, { issue: 2, reason: `commit:${merge2}` }, [
      "--issue",
      "2",
    ]);
    assert.equal(result.code, 0, result.out);
    assert.deepEqual(result.wakes, [
      {
        repo: "acme/app",
        issue: 2,
        stage: "finish",
        reason: `commit:${merge2}`,
        assignee: 5,
      },
    ]);
  });

  it("waits for the push while the merge's runs are not known", async () => {
    const red = await redMain();
    red.addIssue(2);
    red.merge(5, "nibfin/issue-2", merge2, {});
    withoutRuns(red, merge2);
    const result = await workerRoute(red, { issue: 2 }, ["--issue", "2"]);
    assert.equal(result.code, 0, result.out);
    assert.deepEqual(result.wakes, []);
    assert.match(result.out, /acme\/app#2: nothing to run \(awaiting-cd/);
  });

  it("waits on pending push runs, then finishes once they pass", async () => {
    const red = await redMain();
    red.addIssue(2);
    red.merge(5, "nibfin/issue-2", merge2, { CI: null });
    const waiting = await workerRoute(red, { issue: 2 }, ["--issue", "2"]);
    assert.deepEqual(waiting.wakes, []);
    red.complete(merge2, { CI: "success" });
    const done = await workerRoute(red, { issue: 2 }, ["--issue", "2"]);
    assert.deepEqual(done.wakes, [
      { repo: "acme/app", issue: 2, stage: "finish", assignee: 5 },
    ]);
  });

  it("does not route a job whose writers have no write access", async () => {
    const red = await redMain();
    red.addIssue(2);
    const result = await workerRoute(
      red,
      { issue: 2, unconditional: false, writers: ["stranger"] },
      ["--issue", "2"],
    );
    assert.equal(result.code, 0);
    assert.deepEqual(result.wakes, []);
    assert.match(result.out, /No writer of this job has write access; not routed/);
    assert.deepEqual(red.world.issues.github.writes(), []);
  });

  it("routes an Issue an installed App's bot opened (Proposal R3.56)", async () => {
    const red = await redMain();
    red.addIssue(2);
    red.merge(5, "nibfin/issue-2", merge2, {});
    activity(red, [merge2]);
    const result = await workerRoute(
      red,
      { issue: 2, unconditional: false, writers: ["stranger", "nibfin-plus[bot]"] },
      ["--issue", "2"],
    );
    assert.equal(result.code, 0, result.out);
    assert.deepEqual(result.wakes, [
      { repo: "acme/app", issue: 2, stage: "finish", assignee: 5 },
    ]);
  });

  it("names the job in the pending comment of a failure", async () => {
    const red = await redMain();
    red.addIssue(2);
    red.merge(5, "nibfin/issue-2", merge2, { CI: "success" });
    const result = await workerRoute(red, { issue: 2 }, ["--issue", "2"], () => ({
      status: 403,
      body: { code: "HOST_WAKE_OUT_OF_SCOPE", message: "no" },
    }));
    assert.equal(result.code, 1);
    assert.match(result.out, /HOST_WAKE_OUT_OF_SCOPE/);
    const posted = red.world.issues.github
      .writes()
      .map((call) => JSON.stringify(call.body))
      .join("\n");
    assert.match(posted, new RegExp(`job ${jobId}`));
  });

  it("refuses a command that is not the job's", async () => {
    const red = await redMain();
    const result = await workerRoute(red, { issue: 2 }, ["--issue", "3"]);
    assert.equal(result.code, 1);
    assert.match(result.out, /STAGE_INPUT_INVALID: --issue differs from NIBFIN_JOB/);
  });
});
