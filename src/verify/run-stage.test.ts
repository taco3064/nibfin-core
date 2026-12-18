import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { freshReads } from "../github/index.ts";
import { commit, fakeLine } from "./fake-line.test.ts";
import { type VerifyStage, verifyStageOf } from "./line.ts";
import { describeResult, parseProgress } from "./round.ts";
import { runVerification } from "./run.ts";

const repo = { owner: "acme", repo: "app" };
const head = commit("c");
const newer = commit("d");
const jobId = "0f8b6a52-3c1d-4e7f-9a2b-5c6d7e8f9a0b";
const title = "Verification failed: test (run)";

const mixed = JSON.stringify({
  verify: {
    test: { run: "npm ci && npm test" },
    deploy: { workflow: "deploy.yml" },
    e2e: { run: "npm run e2e" },
  },
});
const testOnly = JSON.stringify({ verify: { test: { run: "npm test" } } });

function world(config = testOnly) {
  const t = fakeLine(config);
  // The commit a merge during a round adds.
  for (const path of [`commits/${newer}/statuses`, `statuses/${newer}`]) {
    const method = path.startsWith("statuses") ? "POST" : "GET";
    const key = `${method} /repos/acme/app/${path}`;
    const like = `${method} /repos/acme/app/${path.replace(newer, head)}`;
    if (!t.github.routes.has(key)) {
      t.github.routes.set(key, t.github.routes.get(like)!);
    }
  }
  const requested: Array<VerifyStage & { before: string | undefined }> = [];
  const logs: string[] = [];
  const run = () => {
    freshReads(t.github.client);
    return runVerification(
      t.github.client,
      repo,
      (stage) => {
        requested.push({ ...stage, before: t.status(stage.target)?.[1] });
        return Promise.resolve();
      },
      (line) => void logs.push(line),
    );
  };
  /** What the host that ran the stage writes on its target. */
  const result = (
    stage: VerifyStage["stage"],
    code?: string,
    exit?: number,
    target = head,
  ) => {
    const description = describeResult(stage, { jobId, code, exit });
    t.addStatus(target, { state: "pending", description });
  };
  const merge = () => void t.world.commits.unshift(newer);
  return { ...t, requested, logs, run, result, merge };
}

describe("the descriptions of a run stage", () => {
  it("parse back to the stage's progress and fit a status", () => {
    const cases = [
      ["test run: queued", { stage: "test", kind: "queued" }],
      [`e2e run: job ${jobId} passed`, { stage: "e2e", kind: "passed", jobId }],
      [
        describeResult("test", { jobId, code: "JOB_FAILED", exit: 137 }),
        { stage: "test", kind: "failed", jobId, code: "JOB_FAILED", exit: 137 },
      ],
      [
        describeResult("e2e", { jobId, code: "HOST_CONTAINER_START_FAILED" }),
        { stage: "e2e", kind: "failed", jobId, code: "HOST_CONTAINER_START_FAILED" },
      ],
      ["test run: superseded by ddddddd", { stage: "test", kind: "superseded" }],
    ] as const;
    for (const [description, progress] of cases) {
      assert.ok(description.length <= 140);
      assert.deepEqual(parseProgress(description), progress);
    }
    assert.equal(parseProgress("build run: queued"), undefined);
  });
});

describe("the stage a host is asked to run", () => {
  it("keeps only a time limit that is a whole number of minutes", () => {
    const stage = { stage: "test", target: head } as const;
    assert.deepEqual(verifyStageOf({ ...stage, timeoutMinutes: 5, extra: 1 }),
      { ...stage, timeoutMinutes: 5 });
    for (const timeoutMinutes of [0, 1.5, "5"]) {
      assert.deepEqual(verifyStageOf({ ...stage, timeoutMinutes }), stage);
    }
    for (const value of [null, "x", { stage: "deploy", target: head }]) {
      assert.equal(verifyStageOf(value), undefined);
    }
  });
});

describe("a verification line with run stages", () => {
  it("asks for the stage job, then records it as queued", async () => {
    const t = world();
    await t.run();
    assert.deepEqual(t.requested,
      [{ stage: "test", target: head, timeoutMinutes: 15, before: undefined }]);
    assert.deepEqual(t.status(), ["pending", "test run: queued"]);
    assert.deepEqual(t.world.dispatched, []);
  });

  it("asks again for a queued stage on the head, which left no result", async () => {
    const t = world();
    await t.run();
    await t.run();
    assert.equal(t.requested.length, 2);
    assert.deepEqual(t.status(), ["pending", "test run: queued"]);
  });

  it("verifies the target when the last stage passed", async () => {
    const t = world();
    await t.run();
    t.result("test");
    await t.run();
    assert.deepEqual(t.status(), ["success", "verified: test"]);
    assert.deepEqual(t.world.issues, []);
  });

  it("goes through run and workflow stages in order", async () => {
    const t = world(mixed);
    await t.run();
    t.result("test");
    await t.run();
    assert.deepEqual(t.world.dispatched, ["deploy.yml"]);
    t.finish();
    await t.run();
    assert.deepEqual(t.status(), ["pending", "e2e run: queued"]);
    t.result("e2e");
    await t.run();
    assert.deepEqual(t.status(), ["success", "verified: test, deploy, e2e"]);
    assert.deepEqual(t.requested.map(({ stage }) => stage), ["test", "e2e"]);
  });

  it("files a request naming the job of a failing command", async () => {
    const t = world();
    await t.run();
    t.result("test", "JOB_FAILED", 2);
    await t.run();
    assert.deepEqual(t.status(), ["pending", "test run (rerun): queued"]);
    t.result("test", "JOB_FAILED", 2);
    await t.run();
    assert.deepEqual(t.status(), ["failure", "test run failed"]);
    const [issue] = t.world.issues;
    assert.equal(issue.title, title);
    assert.equal(t.world.statuses.get(head)![0].target_url, issue.html_url);
    assert.match(issue.body, /`test` stage \(command `run`\)/);
    assert.ok(issue.body.includes(`Run: job ${jobId}`));
    assert.ok(issue.body.includes("ended `JOB_FAILED` with exit code 2."));
    assert.ok(issue.body.includes(`nibfin host log ${jobId}`));
  });

  it("says in the request that the memory budget ran out (R6.35)", async () => {
    const t = world();
    await t.run();
    t.result("test", "JOB_MEMORY_EXHAUSTED", 137);
    await t.run();
    t.result("test", "JOB_MEMORY_EXHAUSTED", 137);
    await t.run();
    const [issue] = t.world.issues;
    assert.match(issue.body, /ended `JOB_MEMORY_EXHAUSTED` with exit code 137\./);
    assert.match(issue.body, /memory budget ran out.*\(`--jobs`\).*\(`--memory`\)/);
  });

  it("files a request for a stage that could not start", async () => {
    const t = world();
    await t.run();
    t.result("test", "STAGE_GIT_FAILED");
    await t.run();
    t.result("test", "STAGE_GIT_FAILED");
    await t.run();
    assert.ok(t.world.issues[0].body.includes("ended `STAGE_GIT_FAILED`."));
  });

  it("supersedes a queued stage behind the head without a request", async () => {
    const t = world();
    await t.run();
    t.merge();
    await t.run();
    assert.deepEqual(t.status(head),
      ["pending", "test run: superseded by ddddddd"]);
    assert.deepEqual(t.status(newer), ["pending", "test run: queued"]);
    assert.deepEqual(t.requested.at(-1)!.target, newer);
    assert.deepEqual(t.world.cancelled, []);
    assert.deepEqual(t.world.issues, []);
  });

  it("supersedes an earlier stage that passed behind the head", async () => {
    const t = world(mixed);
    await t.run();
    t.result("test");
    t.merge();
    await t.run();
    assert.deepEqual(t.status(head),
      ["pending", "test run: superseded by ddddddd"]);
    assert.deepEqual(t.world.dispatched, []);
    await t.run();
    assert.deepEqual(t.status(newer), ["pending", "test run: queued"]);
  });

  it("verifies the old target when its last stage passed, then goes on", async () => {
    const t = world();
    await t.run();
    t.result("test");
    t.merge();
    await t.run();
    assert.deepEqual(t.status(head), ["success", "verified: test"]);
    assert.deepEqual(t.status(newer), ["pending", "test run: queued"]);
  });

  it("fails the old target when its stage failed twice, then goes on", async () => {
    const t = world();
    await t.run();
    t.result("test", "JOB_FAILED", 1);
    await t.run();
    t.result("test", "JOB_FAILED", 1);
    t.merge();
    await t.run();
    assert.deepEqual(t.status(head), ["failure", "test run failed"]);
    assert.equal(t.world.issues[0].title, title);
    assert.deepEqual(t.status(newer), ["pending", "test run: queued"]);
  });
});
