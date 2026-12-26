import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, it } from "node:test";
import { allArgs, exists, harness, now, sha, token } from "./drive-host.test.ts";
import { digestImage, jobId, otherJobId } from "./fixtures.test.ts";
import { type HostJob, InvalidJob, parseJob } from "./job.ts";
import { wakeOf } from "./job-socket.ts";
import { buildStatus } from "./status.ts";

const stageJob: HostJob = {
  id: jobId,
  repo: "octo/app",
  stage: "verify",
  writers: [],
  unconditional: true,
  verifyStage: { stage: "test", target: sha },
};

const repo = { owner: "octo", repo: "app" };
const written = (description: string) => [repo, sha, "pending", description];

const initEntrypoint =
  "[\"/usr/bin/tini-static\",\"--\",\"/usr/local/bin/docker-entrypoint.sh\"]";

/** The `podman run` arguments of a stage job's container, after the labels. */
async function ran(settings: object = {}) {
  const h = await harness({ settings });
  h.host.handle(stageJob);
  await h.host.idle();
  return h;
}

describe("Host: a verification stage's container", () => {
  it("gets the checkout and the tools, and no token, socket or login", async () => {
    const h = await ran();
    const jobDir = join(h.dir, "jobs", jobId);
    const [run] = h.runs();
    assert.deepEqual(run.args, [
      "run", "--detach",
      "--name", `nibfin-job-${jobId}`,
      "--userns=keep-id:uid=1000,gid=1000",
      "--label", "io.github.taco3064.nibfin.repo=octo/app",
      "--label", `io.github.taco3064.nibfin.job=${jobId}`,
      "--label", "io.github.taco3064.nibfin.stage=verify",
      "--label", "io.github.taco3064.nibfin.verify-stage=test",
      "--label", `io.github.taco3064.nibfin.verify-target=${sha}`,
      "--label", "io.github.taco3064.nibfin.user=42",
      "--entrypoint", initEntrypoint,
      "--pids-limit", "4096",
      "--cgroup-conf", "cpu.weight=10",
      "--volume", `${jobDir}/workspace:/workspace:Z`,
      "--volume", "nibfin-tools:/nibfin/tools",
      "--env", "NIBFIN_WORKSPACE=/workspace",
      "--env", "NIBFIN_TOOL_CACHE=/nibfin/tools",
      digestImage, "nibfin", "verify-run", "--stage", "test",
    ]);
    for (const name of ["NIBFIN_GITHUB_TOKEN", "NIBFIN_GITHUB_BOT", "NIBFIN_JOB"]) {
      assert.equal(run.env[name], undefined);
    }
    assert.deepEqual(h.sockets, []);
    assert.doesNotMatch(allArgs(h), /ghs_one|nibfin-home|host\.sock/);
    // Older images are removed by agent stages only.
    assert.equal(h.podman.calls.filter((c) => c.args[0] === "images").length, 0);
  });

  it("has no limits and no CPU weight when the limits are off", async () => {
    const h = await ran({ limits: { enabled: false } });
    assert.doesNotMatch(h.runs()[0].args.join(" "),
      /--pids-limit|--memory|--cpus|--cgroup-conf|cpu\.weight/);
  });

  it("runs in the slice with the low CPU weight", async () => {
    const h = await ran({
      slots: 1, providers: { claude: {} }, cgroupSlice: "nibfin.slice",
      cgroupPath: "/user.slice/nibfin.slice",
    });
    const { args } = h.runs()[0];
    assert.equal(args[args.indexOf("--cgroup-parent") + 1], "nibfin.slice");
    assert.ok(args.includes("cpu.weight=10"));
    assert.doesNotMatch(args.join(" "), /--memory|--cpus|memory\.high/);
  });

  it("checks out exactly the target, with the token only for the fetch", async () => {
    const h = await ran();
    const workspace = join(h.dir, "jobs", jobId, "workspace");
    const safe = ["-c", "core.hooksPath=/dev/null", "-c", "credential.helper="];
    assert.deepEqual(h.gitCalls.map((call) => call.args), [
      [...safe, "init", "--quiet", "--template=", workspace],
      [...safe, "-C", workspace, "fetch", "--quiet", "--depth", "1", "--no-tags",
        "https://github.com/octo/app.git", sha],
      [...safe, "-C", workspace, "checkout", "--quiet", "--detach", "FETCH_HEAD"],
      [...safe, "ls-tree", "HEAD", "--", ".nibfin/Containerfile"],
    ]);
    assert.deepEqual(
      h.gitCalls.map((call) => call.env.GIT_CONFIG_VALUE_0 !== undefined),
      [false, true, false, false],
    );
  });
});

describe("Host: a verification stage's result", () => {
  it("writes passed on the target and acks success", async () => {
    const h = await ran();
    assert.deepEqual(h.statuses, [written(`test run: job ${jobId} passed`)]);
    assert.deepEqual(h.done, [[jobId, "success"]]);
    assert.deepEqual(h.reports, []);
    assert.equal(await exists(join(h.dir, "jobs", jobId)), false);
  });

  it("writes the exit code of a failing command", async () => {
    const h = await harness();
    h.world.exitCode = 2;
    h.host.handle(stageJob);
    await h.host.idle();
    assert.deepEqual(h.statuses,
      [written(`test run: job ${jobId} failed JOB_FAILED (exit 2)`)]);
    assert.deepEqual(h.done, [[jobId, "JOB_FAILED"]]);
  });

  it("writes the memory cause of exit 137", async () => {
    const h = await harness();
    h.world.exitCode = 137;
    h.world.oomKilled = true;
    h.host.handle(stageJob);
    await h.host.idle();
    assert.deepEqual(h.statuses,
      [written(`test run: job ${jobId} failed JOB_MEMORY_EXHAUSTED (exit 137)`)]);
    assert.deepEqual(h.done, [[jobId, "JOB_MEMORY_EXHAUSTED"]]);
  });

  for (const [code, arrange] of [
    ["STAGE_GIT_FAILED", (h) => h.setGitFails(true)],
    ["STAGE_IMAGE_PULL_FAILED", (h) => void (h.world.pullFailures = 4)],
    ["HOST_CONTAINER_START_FAILED", (h) => void (h.world.startFails = true)],
  ] as Array<[string, (h: Awaited<ReturnType<typeof harness>>) => unknown]>) {
    it(`writes ${code} for a stage that could not start`, async () => {
      const h = await harness();
      arrange(h);
      h.host.handle(stageJob);
      await h.host.idle();
      assert.deepEqual(h.statuses, [written(`test run: job ${jobId} failed ${code}`)]);
      assert.deepEqual(h.done, [[jobId, code]]);
      assert.doesNotMatch(await h.log(jobId), /ghs_one/);
    });
  }

  it("holds the job while the result cannot be written, then writes it", async () => {
    const h = await harness();
    h.statusFailures.push(new Error("offline"));
    h.host.handle(stageJob);
    await h.host.idle();
    const [held] = h.host.jobs();
    assert.equal(held.state, "held");
    assert.equal(held.code, "GITHUB_UNAVAILABLE");
    assert.match(held.reason!, /offline; the stage's result could not be written/);
    assert.deepEqual(h.done, []);
    h.host.continueHeld();
    await h.host.idle();
    // The exited container is not run again.
    assert.equal(h.runs().length, 1);
    assert.deepEqual(h.statuses, [written(`test run: job ${jobId} passed`)]);
    assert.deepEqual(h.done, [[jobId, "success"]]);
  });

  it("does not write the result again after a failed done", async () => {
    const h = await harness();
    h.doneFailures.push(new Error("offline"));
    h.host.handle(stageJob);
    await h.host.idle();
    h.host.continueHeld();
    await h.host.idle();
    assert.equal(h.statuses.length, 1);
    assert.deepEqual(h.done, [[jobId, "success"]]);
  });

  it("renews a token that expires too soon to write with", async () => {
    const h = await harness();
    h.tokens.push(token("ghs_one", now + 1000), token("ghs_two"));
    h.host.handle(stageJob);
    await h.host.idle();
    assert.equal(h.tokenCalls.length, 2);
    assert.equal(h.statuses.length, 1);
  });

  it("writes nothing for a stopped job", async () => {
    const h = await harness();
    const gate = h.gate("status");
    h.statusFailures.push(new Error("aborted"));
    h.host.handle(stageJob);
    await gate.entered;
    const stopped = h.host.stop(jobId);
    gate.release();
    await stopped;
    await h.host.idle();
    assert.deepEqual(h.statuses, []);
    assert.deepEqual(h.done, [[jobId, "JOB_STOPPED"]]);
    assert.deepEqual(h.host.jobs(), []);
  });

  it("re-attaches to a running stage container without a socket", async () => {
    const h = await harness();
    h.world.containers.set(`nibfin-job-${jobId}`, { running: true, exitCode: 0 });
    h.host.handle(stageJob);
    await h.host.idle();
    assert.deepEqual(h.sockets, []);
    assert.equal(h.statuses.length, 1);
  });

  it("finishes an exited stage container found on start", async () => {
    const h = await harness();
    h.world.containers.set(`nibfin-job-${jobId}`, { running: false, exitCode: 3 });
    const label = (name: string) => `io.github.taco3064.nibfin.${name}`;
    h.world.exited = [{ Labels: {
      [label("job")]: jobId,
      [label("repo")]: "octo/app",
      [label("stage")]: "verify",
      [label("verify-stage")]: "e2e",
      [label("verify-target")]: sha,
    } }];
    await h.host.sweep();
    await h.host.idle();
    assert.deepEqual(h.statuses,
      [written(`e2e run: job ${jobId} failed JOB_FAILED (exit 3)`)]);
    assert.equal(h.runs().length, 0);
  });
});

describe("Host: verification slots and messages", () => {
  it("counts running stage jobs apart from the provider slots", async () => {
    const h = await harness({ settings: { verificationSlots: 2 } });
    const gate = h.gate("podman wait");
    h.host.handle(stageJob);
    await gate.entered;
    const worker = { state: "connected" as const, since: "" };
    const status = buildStatus(h.settings, worker, h.host.jobs(), now);
    assert.deepEqual(status.verification, { total: 2, busy: 1 });
    assert.deepEqual(status.jobs[0].verifyStage, stageJob.verifyStage);
    assert.ok(Object.values(status.slots).every(({ busy }) => busy === 0));
    gate.release();
    await h.host.idle();
  });

  const message = {
    type: "job",
    id: otherJobId,
    repo: "octo/app",
    stage: "verify",
    writers: [],
    unconditional: true,
  };

  it("takes a stage only on a verify job, and only a valid one", () => {
    const verifyStage = { stage: "e2e", target: sha };
    assert.deepEqual(
      parseJob({ ...message, verifyStage: { ...verifyStage, extra: 1 } }).verifyStage,
      verifyStage,
    );
    for (const bad of [
      { ...message, verifyStage: { stage: "deploy", target: sha } },
      { ...message, verifyStage: { stage: "test", target: "abc" } },
      { ...message, verifyStage: null },
      { ...message, stage: "route", issue: 1, verifyStage },
    ]) {
      assert.throws(() => parseJob(bad), InvalidJob);
    }
  });

  it("relays a stage wake only for the job's own repository", () => {
    const verifyStage = { stage: "test", target: sha };
    const wake = (body: object) => wakeOf(JSON.stringify(body), stageJob);
    const body = { repo: "octo/app", stage: "verify", verifyStage };
    assert.deepEqual(wake(body), body);
    assert.throws(() => wake({ ...body, repo: "octo/lib" }),
      { code: "HOST_WAKE_OUT_OF_SCOPE" });
    for (const bad of [
      { ...body, verifyStage: { stage: "deploy", target: sha } },
      { ...body, stage: "route", issue: 1 },
    ]) {
      assert.throws(() => wake(bad), { code: "BODY_INVALID" });
    }
  });
});
