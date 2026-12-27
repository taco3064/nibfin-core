// A `Host` whose job container fails to start while its user namespace is set up.
import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  agentJob,
  exists,
  harness,
  namespaceError,
  routeJob,
  sha,
} from "./drive-host.test.ts";
import { jobId, otherJobId } from "./fixtures.test.ts";
import type { HostJob } from "./job.ts";

type Harness = Awaited<ReturnType<typeof harness>>;

const name = `nibfin-job-${jobId}`;
const created = () => ({ running: false, exitCode: 0, status: "created" });
const stageJob: HostJob = {
  id: jobId, repo: "octo/app", stage: "verify", writers: [], unconditional: false,
  sha, verifyStage: { stage: "test", target: sha },
};

async function run(h: Harness, job: HostJob) {
  h.host.handle(job);
  await h.host.idle();
}

describe("Host: a container start that fails for a moment", () => {
  it("runs an agent, a light and a verification job after a retry", async () => {
    for (const job of [agentJob, routeJob, stageJob]) {
      const h = await harness();
      h.world.namespaceFailures = 2;
      await run(h, job);
      assert.deepEqual(h.done, [[job.id, "success"]]);
      assert.equal(h.runs().length, 3);
      assert.deepEqual(h.reports, []);
      assert.equal(h.world.containers.size, 0);
      assert.ok(h.statuses.every((status) => !String(status[3]).includes("failed")));
      const log = await h.log(job.id);
      assert.match(log, /retry 2 of 3\): exit code 126: .*; waiting 4 s/);
      assert.doesNotMatch(log, /ghs_one/);
    }
  });

  it("reports the failure as before once the retries are used up", async () => {
    const h = await harness();
    h.world.namespaceFailures = 4;
    await run(h, agentJob);
    assert.equal(h.runs().length, 4);
    assert.deepEqual(h.done, [[jobId, "HOST_CONTAINER_START_FAILED"]]);
    const cause = h.reports[0][3] as Error;
    assert.match(cause.message, /ping_group_range/);
    assert.doesNotMatch(cause.message, /ghs_one/);
    assert.doesNotMatch(await h.log(jobId), /ghs_one/);
    assert.equal(h.world.containers.size, 0);
    assert.equal(h.sockets[0].closed, true);

    const stage = await harness();
    stage.world.namespaceFailures = 4;
    await run(stage, stageJob);
    assert.match(String(stage.statuses[0][3]), /failed HOST_CONTAINER_START_FAILED/);
  });

  it("starts no container after a stop during a retry wait", async () => {
    const h = await harness();
    h.world.namespaceFailures = 4;
    const held = h.gate("wait");
    h.host.handle(agentJob);
    await held.entered;
    await h.host.stop(jobId);
    held.release();
    await h.host.idle();
    assert.equal(h.runs().length, 1);
    assert.deepEqual(h.done, [[jobId, "JOB_STOPPED"]]);
    assert.deepEqual(h.reports, []);
    assert.equal(h.world.containers.size, 0);
    assert.equal(await exists(join(h.dir, "jobs", jobId)), false);
  });

  it("runs a replayed job from the start over a never-started container", async () => {
    const h = await harness();
    h.world.containers.set(name, created());
    await run(h, agentJob);
    assert.deepEqual(h.done, [[jobId, "success"]]);
    assert.equal(h.runs().length, 1);
    assert.match(await h.log(jobId), /Removing the container .* never started/);
  });

  it("gives no place to a waiting job's never-started container", async () => {
    const settings = { providers: { claude: { slots: 1 } } };
    for (const stops of [true, false]) {
      const h = await harness({ settings });
      h.world.containers.set(name, created());
      const held = h.gate("token");
      h.host.handle({ ...agentJob, id: otherJobId, issue: 8 });
      await held.entered;
      h.host.handle(agentJob);
      for (let i = 0; i < 20; i += 1) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      assert.equal(h.host.jobs()[1].state, "waiting");
      if (stops) {
        // The leftover container is still removed, though the job never ran.
        await h.host.stop(jobId);
        assert.equal(h.world.containers.has(name), false);
      }
      held.release();
      await h.host.idle();
      assert.deepEqual(h.done.map(([, result]) => result).sort(),
        stops ? ["JOB_STOPPED", "success"] : ["success", "success"]);
    }
  });

  it("follows a container that started despite the error", async () => {
    const h = await harness();
    h.world.override = (args) => {
      if (args[0] !== "run") {
        return undefined;
      }
      h.world.containers.set(name, { running: true, exitCode: 0, status: "running" });
      return { exitCode: 126, stderr: namespaceError };
    };
    await run(h, agentJob);
    assert.equal(h.runs().length, 1);
    assert.deepEqual(h.done, [[jobId, "success"]]);
  });
});
