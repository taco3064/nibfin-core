import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fakeToken } from "../github/fake-github.test.ts";
import { fakeTokens, workerEnv } from "../stages/fake-worker.test.ts";
import { fakeLine, line } from "../verify/fake-line.test.ts";
import { capture } from "./fake-io.test.ts";
import { defaultRunDeps, type RunDeps } from "./run.ts";

function deps(config = line(), job: Record<string, unknown> = {}) {
  const t = fakeLine(config);
  const env = {
    ...workerEnv({ issue: undefined, stage: "verify", ...job }),
    NIBFIN_GITHUB_TOKEN: fakeToken,
  };
  const run: RunDeps = {
    ...defaultRunDeps,
    env,
    connectJob: (_route, token) =>
      Promise.resolve({ client: t.github.client, tokens: fakeTokens(token) }),
  };
  return { ...t, run };
}

const verify = ["verify", "--repo", "acme/app"];

describe("nibfin verify", () => {
  it("runs one pass of the repository's line with the job's client", async () => {
    const t = deps();
    const result = await capture(verify, t.run);
    assert.equal(result.code, 0);
    assert.match(result.stdout, /verifying c{40}\n/);
    assert.deepEqual(t.world.dispatched, ["test.yml"]);
  });

  it("asks the Worker for a run stage's job through the job socket", async () => {
    const t = deps('{ "verify": { "test": { "run": "npm test" } } }');
    const posted: unknown[] = [];
    const result = await capture(verify, {
      ...t.run,
      post: (_socket, path, body) => {
        posted.push([path, body]);
        return Promise.resolve({ status: 202, body: { state: "queued", id: "j" } });
      },
    });
    assert.equal(result.code, 0);
    assert.deepEqual(posted, [["/jobs", {
      repo: "acme/app",
      stage: "verify",
      verifyStage: { stage: "test", target: "c".repeat(40), timeoutMinutes: 15 },
    }]]);
    assert.deepEqual(t.status(), ["pending", "test run: queued"]);
  });

  it("sends the Worker a workflow stage's limit", async () => {
    const t = deps(
      '{ "verify": { "test": { "workflow": "test.yml", "timeoutMinutes": 30 } } }',
    );
    const posted: unknown[] = [];
    const result = await capture(verify, {
      ...t.run,
      post: (_socket, path, body) => {
        posted.push([path, body]);
        return Promise.resolve({ status: 200, body: { state: "limit" } });
      },
    });
    assert.equal(result.code, 0);
    assert.deepEqual(posted, [["/limit", { minutes: 30 }]]);
    assert.doesNotMatch(result.stdout, /did not take/);
    assert.deepEqual(t.world.dispatched, ["test.yml"]);
  });

  it("logs a refused limit and goes on with the pass", async () => {
    const t = deps();
    const result = await capture(verify, {
      ...t.run,
      post: () =>
        Promise.resolve({ status: 403, body: { code: "HOST_LIMIT_OUT_OF_SCOPE" } }),
    });
    assert.equal(result.code, 0);
    const refusal = "HOST_LIMIT_OUT_OF_SCOPE: POST /limit on the job socket answered 403";
    assert.ok(result.stdout.includes(`did not take the stage's limit: ${refusal}\n`));
    assert.deepEqual(t.world.dispatched, ["test.yml"]);
  });

  it("exits 1 with the code of a failure it cannot report", async () => {
    const t = deps('{ "verify": 5 }');
    const result = await capture(verify, t.run);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /CONFIG_INVALID/);
  });

  it("takes only a verify job of the named repository", async () => {
    for (const [args, job, message] of [
      [["verify"], {}, /only --repo/],
      [["verify", "--issue", "1"], {}, /only --repo/],
      [["verify", "--repo", "acme/lib"], {}, /--repo differs/],
      [verify, { stage: "route", issue: 1 }, /--stage differs/],
    ] as const) {
      const t = deps(line(), job);
      const result = await capture(args, t.run);
      assert.equal(result.code, 1);
      assert.match(result.stderr, message);
      assert.deepEqual(t.github.calls, []);
    }
  });

  it("connects through the job socket by default", async () => {
    const t = deps();
    const result = await capture(verify, { ...t.run, connectJob: undefined });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /^nibfin: /);
  });
});
