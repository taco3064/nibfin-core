import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { rejection } from "../github/fake-github.test.ts";
import {
  checkJobSubject,
  commitReason,
  readJobRoute,
  runReference,
  seenCommitOf,
} from "./job-route.ts";
import { jobId, mergeSha, workerEnv, workerRoute } from "./fake-worker.test.ts";

const repo = { owner: "acme", repo: "app" };

async function invalid(env: NodeJS.ProcessEnv): Promise<string> {
  const error = await rejection(Promise.resolve().then(() => readJobRoute(env)));
  assert.equal((error as { code: string }).code, "STAGE_INPUT_INVALID");
  return (error as Error).message;
}

describe("readJobRoute", () => {
  it("is the Actions route without NIBFIN_JOB", () => {
    assert.deepEqual(readJobRoute({ NIBFIN_RUN_REPO: "acme/runner" }), {
      kind: "actions",
    });
  });

  it("reads the job, the bot and the socket", () => {
    const route = workerRoute({ reason: "ci-failure", writers: ["ann"] });
    assert.equal(route.kind, "worker");
    assert.equal(route.bot, "nibfin-app[bot]");
    assert.equal(route.socket, "/nibfin/out/host.sock");
    assert.deepEqual(route.job, {
      id: jobId,
      repo: "acme/app",
      issue: 1,
      stage: "route",
      reason: "ci-failure",
      writers: ["ann"],
      unconditional: true,
    });
  });

  for (const name of ["NIBFIN_RUN_REPO", "NIBFIN_RUN_ID"]) {
    it(`refuses NIBFIN_JOB together with ${name}`, async () => {
      const message = await invalid({ ...workerEnv(), [name]: "1" });
      assert.equal(message, `NIBFIN_JOB cannot be set together with ${name}`);
    });
  }

  it("names a malformed job without its value", async () => {
    const secret = "not-json-secret";
    const message = await invalid({ ...workerEnv(), NIBFIN_JOB: secret });
    assert.equal(message, "NIBFIN_JOB is not a valid job (it is not JSON)");
    assert.equal(
      await invalid({ ...workerEnv(), NIBFIN_JOB: "[1]" }),
      "NIBFIN_JOB is not a valid job (the job is not an object)",
    );
    assert.equal(
      await invalid({ ...workerEnv(), NIBFIN_JOB: "null" }),
      "NIBFIN_JOB is not a valid job (the job is not an object)",
    );
    assert.equal(
      await invalid(workerEnv({ stage: "nope" })),
      "NIBFIN_JOB is not a valid job (stage is not a Nibfin stage)",
    );
  });

  it("needs an App bot login", async () => {
    for (const bot of [undefined, "taco", "x[bot] "]) {
      const message = await invalid({ ...workerEnv(), NIBFIN_GITHUB_BOT: bot });
      assert.equal(message, "NIBFIN_GITHUB_BOT must be an App bot login <slug>[bot]");
    }
  });

  it("needs an absolute socket path", async () => {
    for (const socket of [undefined, "host.sock"]) {
      const message = await invalid({ ...workerEnv(), NIBFIN_HOST_SOCKET: socket });
      assert.equal(message, "NIBFIN_HOST_SOCKET must be an absolute path");
    }
  });
});

describe("checkJobSubject", () => {
  it("checks nothing under the Actions route", () => {
    checkJobSubject({ kind: "actions" }, { repo, stage: "deliver", issue: 9 });
  });

  it("accepts the job's repository without case, Issue and stage", () => {
    const route = workerRoute();
    const upper = { owner: "Acme", repo: "App" };
    checkJobSubject(route, { repo: upper, stage: "route", issue: 1 });
  });

  it("accepts the job's commit", () => {
    const route = workerRoute({ issue: undefined, sha: mergeSha });
    checkJobSubject(route, { repo, stage: "route", sha: mergeSha.toUpperCase() });
  });

  const cases: Array<[string, Parameters<typeof checkJobSubject>[1]]> = [
    ["--repo", { repo: { owner: "acme", repo: "other" }, stage: "route", issue: 1 }],
    ["--stage", { repo, stage: "deliver", issue: 1 }],
    ["--issue", { repo, stage: "route", issue: 2 }],
    ["--sha", { repo, stage: "route", issue: 1, sha: mergeSha }],
  ];
  for (const [option, subject] of cases) {
    it(`refuses a different ${option}`, () => {
      assert.throws(() => checkJobSubject(workerRoute(), subject), {
        code: "STAGE_INPUT_INVALID",
        message: `${option} differs from NIBFIN_JOB`,
      });
    });
  }
});

describe("runReference", () => {
  it("is the Actions run URL, or nothing without one", () => {
    assert.equal(
      runReference({ runRepo: { owner: "acme", repo: "runner" }, runId: 7 }),
      "https://github.com/acme/runner/actions/runs/7",
    );
    assert.equal(runReference({ route: { kind: "actions" } }), undefined);
  });

  it("is the job id under the Worker route", () => {
    assert.equal(runReference({ route: workerRoute() }), `job ${jobId}`);
  });
});

describe("seenCommitOf", () => {
  it("reads the commit of a commit:<sha> reason", () => {
    assert.equal(commitReason(mergeSha), `commit:${mergeSha}`);
    assert.equal(seenCommitOf(workerRoute({ reason: commitReason(mergeSha) })), mergeSha);
  });

  it("is nothing for another reason, no reason or the Actions route", () => {
    assert.equal(seenCommitOf(workerRoute({ reason: "ci-failure" })), undefined);
    assert.equal(seenCommitOf(workerRoute()), undefined);
    assert.equal(seenCommitOf({ kind: "actions" }), undefined);
  });
});
