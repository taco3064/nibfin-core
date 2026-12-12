// A job the Worker takes back from this host: what `Host.stop` removes, frees and
// acks, and what the stopped run no longer does.
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  agentJob,
  deleted,
  exists,
  harness,
  routeJob,
  unread,
} from "./drive-host.test.ts";
import { HostError } from "./errors.ts";
import { jobId, otherJobId } from "./fixtures.test.ts";
import type { HostJob } from "./job.ts";
import { WorkerCallError } from "./worker-api.ts";

type Harness = Awaited<ReturnType<typeof harness>>;

const name = `nibfin-job-${jobId}`;
const stopped: [string, string] = [jobId, "JOB_STOPPED"];
const calls = (h: Harness, command: string) =>
  h.podman.calls.filter((c) => c.args[0] === command).length;

/** Starts the job and stops it while its call `at` is unfinished. */
async function stopAt(h: Harness, at: string, job: HostJob = agentJob) {
  const held = h.gate(at);
  h.host.handle(job);
  await held.entered;
  await h.host.stop(jobId);
  return held;
}

/** Releases the unfinished call and checks that the stopped run only cleaned up. */
async function ended(h: Harness, held: { release(): void }) {
  held.release();
  await h.host.idle();
  assert.deepEqual(h.done, [stopped]);
  assert.deepEqual(h.host.jobs(), []);
  assert.equal(h.world.containers.size, 0);
  assert.equal(await exists(join(h.dir, "jobs", jobId)), false);
  assert.doesNotMatch(h.lines.join("\n"), /held with/);
}

describe("Host: a job the Worker takes back", () => {
  const unfinished = [
    "token", "git", "podman pull", "podman image", "podman images", "socket",
    "podman run",
  ];
  for (const at of unfinished) {
    it(`frees the slot at once and ends the run after its ${at}`, async () => {
      const h = await harness({ settings: { image: "ghcr.io/taco3064/nibfin:main" } });
      const held = await stopAt(h, at);
      assert.deepEqual(h.host.jobs(), []);
      assert.deepEqual(h.done, []);
      assert.equal(await exists(join(h.dir, "jobs", jobId)), false);
      // A replay of the stopped run is ignored, and another job does not wait.
      h.host.handle(agentJob);
      h.host.continueHeld();
      h.host.handle(routeJob);
      for (let i = 0; i < 500 && h.done.length === 0; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
      assert.deepEqual(h.done.splice(0), [[otherJobId, "success"]]);
      const runs = calls(h, "run");
      await ended(h, held);
      assert.equal(calls(h, "run"), runs + (at === "podman run" ? 1 : 0));
      assert.deepEqual(h.reports, []);
      assert.ok(h.sockets.every((socket) => socket.closed));
    });
  }

  it("ignores what podman logs and wait answer after the stop", async () => {
    for (const at of ["podman logs", "podman wait"]) {
      const h = await harness();
      h.world.waitRejects = at === "podman wait";
      const held = await stopAt(h, at);
      await ended(h, held);
      // A stop during `logs` is followed by no `wait`.
      assert.equal(calls(h, "wait"), 0);
      assert.deepEqual(h.reports, []);
    }
    const h = await harness();
    const held = await stopAt(h, "podman wait");
    h.world.containers.set(name, { running: false, exitCode: 1 });
    await ended(h, held);
    assert.deepEqual(h.reports, []);
  });

  it("starts nothing for a container it was only looking up", async () => {
    for (const running of [true, false]) {
      const h = await harness();
      h.world.containers.set(name, { running, exitCode: 1 });
      await ended(h, await stopAt(h, "podman container"));
      assert.equal(h.sockets.length, 0);
      assert.deepEqual(h.reports, []);
    }
    const h = await harness();
    h.world.containers.set(name, { running: true, exitCode: 0 });
    await ended(h, await stopAt(h, "socket"));
    assert.equal(calls(h, "logs"), 0);
    assert.equal(h.sockets[0].closed, true);
  });

  it("pulls no more once stopped during a pull's retry wait", async () => {
    const h = await harness();
    h.world.pullFailures = 4;
    await ended(h, await stopAt(h, "wait"));
    assert.equal(calls(h, "pull"), 1);
    assert.deepEqual(h.reports, []);
  });

  it("cuts off a failure report under way, without a hold or a check", async () => {
    for (const at of ["connect", "report"]) {
      for (const fails of [true, false]) {
        const h = await harness();
        h.world.exitCode = 1;
        if (fails) {
          h.reportFailures.push(new Error("This operation was aborted"));
          h.setConnectFails(at === "connect");
        }
        h.setIssueAnswer(deleted());
        // A finish job runs on a closed Issue too, so its report reads no state.
        const finishJob: HostJob = {
          ...agentJob, stage: "finish", provider: undefined, reason: undefined,
        };
        const held = await stopAt(h, at, finishJob);
        assert.equal(h.signals[0].aborted, true);
        await ended(h, held);
        assert.deepEqual(h.issueReads, []);
        assert.equal(h.reports.length, at === "report" ? 1 : 0);
      }
    }
  });

  it("neither holds nor drops a job stopped while its done is under way", async () => {
    for (const failure of [new Error("offline"), undefined]) {
      const h = await harness();
      const held = await stopAt(h, "done");
      if (failure !== undefined) {
        h.doneFailures.push(failure);
      }
      held.release();
      await h.host.idle();
      // The run's own done, when it got through, is discarded by the Worker.
      assert.deepEqual(h.done.at(-1), stopped);
      assert.equal(h.done.length, failure === undefined ? 2 : 1);
      assert.deepEqual(h.host.jobs(), []);
      assert.doesNotMatch(await h.log(jobId), /Reported success|Held with/);
    }
  });

  it("stops the link for a refused key even for a stopped job", async () => {
    const h = await harness();
    h.tokens.push(new WorkerCallError("HOST_KEY_INVALID", "refused", 401));
    await ended(h, await stopAt(h, "token"));
    assert.equal(h.keyRefused(), 1);
  });

  it("refuses the stopped job's relayed calls and aborts one under way", async () => {
    const h = await harness();
    const held = h.gate("podman wait");
    h.host.handle(agentJob);
    await held.entered;
    const { deps } = h.sockets[0];
    await deps.call("POST", "/jobs", {});
    await h.host.stop(jobId);
    assert.equal((h.workerCalls[0][3] as AbortSignal).aborted, true);
    await assert.rejects(deps.call("POST", "/token"), /HOST_JOB_STOPPED|took this job/);
    assert.equal(h.workerCalls.length, 1);
    await ended(h, held);
  });

  it("drops a held job and removes a container it does not know", async () => {
    const h = await harness();
    h.tokens.push(new HostError("GITHUB_UNAVAILABLE", "x"));
    h.host.handle(agentJob);
    await h.host.idle();
    await h.host.stop(jobId);
    assert.deepEqual(h.done.splice(0), [stopped]);
    assert.deepEqual(h.host.jobs(), []);
    h.world.containers.set(name, { running: true, exitCode: 0 });
    await h.host.stop(jobId);
    assert.deepEqual(h.done, [stopped]);
    assert.equal(h.world.containers.size, 0);
  });

  it("joins a stop repeated during a removal, which a new job waits for", async () => {
    const h = await harness();
    h.world.containers.set(name, { running: true, exitCode: 0 });
    const held = h.gate("podman rm");
    const first = h.host.stop(jobId);
    await held.entered;
    const second = h.host.stop(jobId);
    h.host.handle({ ...agentJob, id: otherJobId });
    await new Promise((resolve) => setTimeout(resolve, 20));
    // Only the stop's own read of the container's usage went before its removal.
    assert.deepEqual(h.podman.calls.map((c) => c.args[1]), ["inspect"]);
    held.release();
    await Promise.all([first, second, h.host.idle()]);
    assert.deepEqual(h.podman.calls.slice(1, 3).map((c) => c.args[0]),
      ["rm", "container"]);
    assert.deepEqual(h.done.filter(([id]) => id === jobId), [stopped, stopped]);
  });

  it("leaves the job to its run when the run ends during the removal", async () => {
    const h = await harness();
    const wait = h.gate("podman wait");
    h.host.handle(agentJob);
    await wait.entered;
    const removal = h.gate("podman rm");
    const stop = h.host.stop(jobId);
    await removal.entered;
    wait.release();
    await h.host.idle();
    assert.deepEqual(h.done, [stopped]);
    removal.release();
    await stop;
    assert.deepEqual(h.done, [stopped]);
  });

  it("keeps a job whose container stays listed, unacked, until a removal works",
    async () => {
      for (const rejects of [false, true]) {
        const h = await harness();
        h.world.removeFails = !rejects;
        h.world.removeRejects = rejects;
        const held = await stopAt(h, "podman wait");
        assert.equal(h.host.jobs()[0].state, "running");
        held.release();
        await h.host.idle();
        const listed = () => h.host.jobs().map(({ state, code }) => [state, code]);
        const kept = [["held", "HOST_PODMAN_FAILED"]];
        assert.deepEqual(listed(), kept);
        h.host.continueHeld();
        h.host.handle(agentJob);
        await h.host.stop(jobId);
        assert.deepEqual(listed(), kept);
        assert.deepEqual(h.done, []);
        assert.match(h.lines.join("\n"), /kept the container/);
        h.world.removeFails = false;
        h.world.removeRejects = false;
        await h.host.stop(jobId);
        assert.deepEqual(h.done, [stopped]);
        assert.deepEqual(h.host.jobs(), []);
      }
    });

  it("lists a freed job again when its late run leaves a container", async () => {
    const h = await harness();
    const held = await stopAt(h, "podman run");
    assert.deepEqual(h.host.jobs(), []);
    h.world.removeFails = true;
    held.release();
    await h.host.idle();
    assert.equal(h.host.jobs()[0].code, "HOST_PODMAN_FAILED");
    assert.deepEqual(h.done, []);
  });

  it("does nothing more about an unknown id it cannot remove", async () => {
    const h = await harness();
    h.world.removeFails = true;
    await h.host.stop(jobId);
    assert.deepEqual(h.done, []);
    assert.deepEqual(h.host.jobs(), []);
  });

  it("logs an ack and a directory removal that fail, and forgets the job", async () => {
    const h = await harness();
    await writeFile(join(h.dir, "jobs"), "not a directory");
    h.doneFailures.push(new HostError("HOST_WORKER_UNREACHABLE", "down"));
    await h.host.stop(jobId);
    assert.deepEqual(h.host.jobs(), []);
    assert.match(h.lines.join("\n"), /kept the job directory: .*ENOTDIR/);
    assert.match(h.lines.join("\n"), /HOST_WORKER_UNREACHABLE: down/);
  });

  it("holds no stopped job whose log cannot be opened", async () => {
    const h = await harness();
    await writeFile(join(h.dir, "logs"), "not a directory");
    h.host.handle(agentJob);
    await h.host.stop(jobId);
    await h.host.idle();
    assert.deepEqual(h.done, [stopped]);
    assert.deepEqual(h.host.jobs(), []);
  });

  it("asks for a token again before a held job's report", async () => {
    const h = await harness();
    h.world.exitCode = 1;
    h.reportFailures.push(unread());
    h.host.handle(agentJob);
    await h.host.idle();
    h.tokens.push(new WorkerCallError("JOB_NOT_YOURS", "gone", 403));
    h.host.continueHeld();
    await h.host.idle();
    assert.equal(h.tokenCalls.length, 2);
    assert.equal(h.reports.length, 1);
    assert.deepEqual(h.done, []);
    assert.deepEqual(h.host.jobs(), []);
  });

  it("drops a job whose done is refused as not its own", async () => {
    const h = await harness();
    h.doneFailures.push(new WorkerCallError("JOB_NOT_YOURS", "gone", 403));
    h.host.handle(agentJob);
    await h.host.idle();
    assert.deepEqual(h.host.jobs(), []);
    assert.equal(h.world.containers.size, 0);
    assert.match(await h.log(jobId), /the job is dropped/);
  });
});
