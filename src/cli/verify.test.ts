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
