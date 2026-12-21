// A host that serves several Workers: shared slots, the files and containers each
// connection keeps apart, and the usage records.
import assert from "node:assert/strict";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { agentJob, harness, now, routeJob, sha } from "./drive-host.test.ts";
import { HostError } from "./errors.ts";
import { digestImage, jobId, otherJobId, settingsJson } from "./fixtures.test.ts";
import { type HostJob } from "./job.ts";
import { containerName, hostLabel, Podman } from "./podman.ts";
import { runArgs } from "./run-args.ts";
import { agentKind, SlotPool, verificationKind } from "./slots.ts";
import { buildStatus } from "./status.ts";
import { readUsage } from "./usage.ts";

const stageJob: HostJob = {
  id: jobId,
  repo: "octo/app",
  stage: "verify",
  writers: [],
  unconditional: true,
  verifyStage: { stage: "test", target: sha },
};
const secondStage: HostJob = { ...stageJob, id: otherJobId };

const onePool = () =>
  new SlotPool(new Map([[agentKind, 1], [verificationKind, 1]]), new Map());

const states = (h: Awaited<ReturnType<typeof harness>>) =>
  h.host.jobs().map(({ id, state }) => [id, state]);

/** The default connection's host and a named one's, sharing one slot of each kind. */
async function pair() {
  const pool = onePool();
  const own = await harness({ pool });
  const customer = await harness({ pool, connection: "acme" });
  return { pool, own, customer };
}

/** Starts `stageJob` on `h` and keeps it running until released. */
async function running(h: Awaited<ReturnType<typeof harness>>, job = stageJob) {
  const gate = h.gate("podman wait");
  h.host.handle(job);
  await gate.entered;
  return gate;
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

describe("Hosts sharing their slots", () => {
  it("makes a job wait until another connection's job frees the slot", async () => {
    const { own, customer } = await pair();
    const gate = await running(own);
    customer.host.handle(secondStage);
    // A replay keeps its place and is not counted twice.
    customer.host.handle(secondStage);
    customer.host.continueHeld();
    await settle();
    assert.deepEqual(states(customer), [[otherJobId, "waiting"]]);
    assert.equal(customer.runs().length, 0);
    assert.deepEqual(customer.tokenCalls, []);
    const status = buildStatus(
      customer.settings, undefined, customer.host.jobs(), now);
    assert.equal(status.verification.busy, 0);
    assert.equal(status.worker, undefined);
    gate.release();
    await own.host.idle();
    await customer.host.idle();
    assert.deepEqual(customer.done, [[otherJobId, "success"]]);
  });

  it("starts light jobs while the slots are full", async () => {
    const { own, customer } = await pair();
    const gate = await running(customer);
    own.host.handle(routeJob);
    await own.host.idle();
    assert.equal(own.done.length, 1);
    gate.release();
    await customer.host.idle();
  });

  it("admits a replayed job whose container exists past the total", async () => {
    const { own, customer } = await pair();
    const gate = await running(own);
    customer.world.containers.set(
      containerName(otherJobId, customer.settings, "acme"),
      { running: false, exitCode: 0 });
    customer.host.handle(secondStage);
    await customer.host.idle();
    assert.deepEqual(customer.done, [[otherJobId, "success"]]);
    gate.release();
    await own.host.idle();
  });

  it("keeps a job waiting while Podman cannot say whether it ran", async () => {
    const { own, customer } = await pair();
    const gate = await running(own);
    customer.world.stateFails = true;
    customer.host.handle(secondStage);
    await settle();
    assert.deepEqual(states(customer), [[otherJobId, "waiting"]]);
    assert.match(customer.lines.join("\n"), /HOST_PODMAN_FAILED/);
    customer.world.stateFails = false;
    gate.release();
    await own.host.idle();
    await customer.host.idle();
    assert.deepEqual(customer.done, [[otherJobId, "success"]]);
  });

  it("stops a waiting job without a container, and it never starts", async () => {
    const { own, customer } = await pair();
    const gate = await running(own);
    customer.host.handle(secondStage);
    await settle();
    const calls = customer.podman.calls.length;
    await customer.host.stop(otherJobId);
    assert.deepEqual(customer.done, [[otherJobId, "JOB_STOPPED"]]);
    assert.equal(customer.podman.calls.length, calls);
    assert.deepEqual(customer.host.jobs(), []);
    gate.release();
    await own.host.idle();
    await customer.host.idle();
    assert.equal(customer.runs().length, 0);
  });

  it("removes any container of a job stopped before Podman answered", async () => {
    for (const removeFails of [false, true]) {
      const { pool, own, customer } = await pair();
      const gate = await running(own);
      const exists = customer.gate("podman container");
      customer.host.handle(secondStage);
      await exists.entered;
      customer.world.removeFails = removeFails;
      await customer.host.stop(otherJobId);
      exists.release();
      await settle();
      if (removeFails) {
        // Its container may run, so it holds a slot again.
        assert.deepEqual(states(customer), [[otherJobId, "held"]]);
        assert.deepEqual(customer.done, []);
        assert.equal(pool.declared("acme", verificationKind), 1);
        assert.equal(pool.declared("", verificationKind), 1);
      } else {
        assert.deepEqual(customer.done, [[otherJobId, "JOB_STOPPED"]]);
      }
      gate.release();
      await own.host.idle();
    }
  });

  it("keeps a held job's slot and frees a refused key's", async () => {
    const { own, customer } = await pair();
    customer.doneFailures.push(new Error("offline"));
    customer.host.handle(secondStage);
    await customer.host.idle();
    own.tokens.push(new HostError("HOST_KEY_INVALID", "refused"));
    own.host.handle(stageJob);
    await settle();
    assert.deepEqual(states(own), [[jobId, "waiting"]]);
    customer.host.continueHeld();
    await customer.host.idle();
    await own.host.idle();
    assert.equal(own.keyRefused(), 1);
    assert.deepEqual(own.host.jobs(), []);
  });

  it("drops a job a code host may no longer have a token for", async () => {
    const h = await harness({ connection: "acme" });
    h.tokens.push(new HostError("HOST_NOT_ALLOWED", "not a stage of yours"));
    h.host.handle(stageJob);
    await h.host.idle();
    assert.deepEqual(h.host.jobs(), []);
    assert.deepEqual(h.done, []);
  });
});

const ownConnection = (id: string, installation: number) => ({
  id, kind: "own", worker: `https://${id}.example`, installation, user: 42,
});
const withOwn = {
  connections: [ownConnection("org", 6), ownConnection("team", 7)],
};

describe("the station owner's other connections", () => {
  it("keep the image a rewritten settings.json names, and still run the old one",
    async () => {
      const h = await harness({ settings: withOwn, connection: "org" });
      const next = `ghcr.io/taco3064/nibfin@sha256:${"e".repeat(64)}`;
      await writeFile(join(h.dir, "settings.json"),
        JSON.stringify({ ...settingsJson, ...withOwn, image: next }));
      h.world.override = (args) => {
        if (args[0] === "image" && args[1] === "inspect") {
          const id = args.at(-1) === next ? "fff" : "ddd";
          return { exitCode: 0, stdout: `sha256:${id}\n` };
        }
        if (args[0] === "images" && !args.includes("json")) {
          const list = ["ddd", "eee", "fff"]
            .map((id) => `${id} ghcr.io/taco3064/nibfin`);
          return { exitCode: 0, stdout: list.join("\n") };
        }
        return args[1] === "rm" && args[0] === "image" ? { exitCode: 0 } : undefined;
      };
      h.host.handle(agentJob);
      await h.host.idle();
      assert.deepEqual(h.done, [[jobId, "success"]]);
      const removals = h.podman.calls.map((c) => c.args.join(" "))
        .filter((c) => c.startsWith("image rm"));
      assert.deepEqual(removals, ["image rm eee"]);
      const [run] = h.runs();
      assert.ok(run.args.includes(digestImage));
      assert.ok(!run.args.includes(next));
    });

  it("run agent, light and verification jobs with the owner's login and tools",
    async () => {
      const h = await harness({ settings: withOwn, connection: "org" });
      const base = join(h.dir, "connections", "org");
      const third = "2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e";
      for (const job of [agentJob, routeJob, { ...stageJob, id: third }]) {
        h.host.handle(job);
        await h.host.idle();
      }
      assert.deepEqual(h.done,
        [[jobId, "success"], [otherJobId, "success"], [third, "success"]]);
      const [agent, light, stage] = h.runs().map(({ args }) => args);
      assert.ok(agent.includes("nibfin-home-claude:/nibfin/home"));
      for (const args of [agent, stage]) {
        assert.ok(args.includes("nibfin-tools:/nibfin/tools"));
      }
      assert.ok(light.includes("route"));
      for (const [args, id] of [[agent, jobId], [light, otherJobId]] as const) {
        assert.equal(args[args.indexOf("--name") + 1],
          containerName(id, h.settings, "org"));
        assert.ok(args.includes("io.github.taco3064.nibfin.connection=42/org"));
        assert.ok(args.includes(`${base}/jobs/${id}/out:/nibfin/out:Z`));
      }
      await assert.rejects(access(join(base, "tools")), { code: "ENOENT" });
      // Their usage is the owner's, not a customer's.
      const usage = await readUsage(h.dir);
      assert.deepEqual(usage.connections.map(({ id, jobs }) => [id, jobs.length]),
        [[undefined, 2]]);
    });

  it("share the slots in arrival order", async () => {
    const pool = onePool();
    const options = { pool, settings: withOwn };
    const first = await harness(options);
    const org = await harness({ ...options, connection: "org" });
    const team = await harness({ ...options, connection: "team" });
    const gate = await running(first, agentJob);
    const second = org.gate("podman wait");
    org.host.handle({ ...agentJob, id: otherJobId });
    team.host.handle(agentJob);
    await settle();
    assert.deepEqual(states(org), [[otherJobId, "waiting"]]);
    assert.deepEqual(states(team), [[jobId, "waiting"]]);
    gate.release();
    await second.entered;
    assert.deepEqual(states(team), [[jobId, "waiting"]]);
    second.release();
    await org.host.idle();
    await team.host.idle();
    assert.deepEqual(team.done, [[jobId, "success"]]);
  });
});

describe("a hosting connection's isolation", () => {
  it("labels its containers so no other filter selects them", () => {
    const labels = [
      hostLabel({ user: 42 }),
      hostLabel({ user: 42, instance: "lap" }),
      hostLabel({ user: 42 }, "acme"),
      hostLabel({ user: 42 }, "beta"),
      hostLabel({ user: 42, instance: "lap" }, "acme"),
    ];
    assert.deepEqual(labels.slice(2), [
      "io.github.taco3064.nibfin.connection=42/acme",
      "io.github.taco3064.nibfin.connection=42/beta",
      "io.github.taco3064.nibfin.connection=42.lap/acme",
    ]);
    assert.equal(new Set(labels).size, labels.length);
  });

  it("sweeps only its own containers", async () => {
    const h = await harness({ connection: "acme" });
    await h.host.sweep();
    assert.ok(h.podman.calls[0].args.includes(
      "label=io.github.taco3064.nibfin.connection=42/acme"));
  });

  it("keeps its job directories, logs and tool cache apart", async () => {
    const h = await harness({ connection: "acme" });
    const base = join(h.dir, "connections", "acme");
    const gate = await running(h);
    const [listed] = h.host.jobs();
    assert.equal(listed.connection, "acme");
    assert.equal(listed.log, join(base, "logs", `${jobId}.log`));
    gate.release();
    await h.host.idle();
    const args = h.runs()[0].args;
    assert.ok(args.includes(`${base}/jobs/${jobId}/workspace:/workspace:Z`));
    assert.ok(args.includes(`${base}/tools:/nibfin/tools:z`));
    assert.doesNotMatch(args.join(" "), /nibfin-tools|nibfin-home|nibfin\.user=/);
    assert.match(await readFile(listed.log, "utf8"), /Reported success/);
  });

  it("names its containers apart from every other connection's", () => {
    const names = [
      containerName(jobId, { user: 42 }),
      containerName(jobId, { user: 42 }, "acme"),
      containerName(jobId, { user: 42 }, "Acme"),
      containerName(jobId, { user: 42 }, "beta"),
      containerName(jobId, { user: 42, instance: "a" }, "b.c"),
      containerName(jobId, { user: 42, instance: "a.b" }, "c"),
    ];
    assert.equal(new Set(names).size, names.length);
    for (const name of names.slice(1)) {
      assert.match(name, new RegExp(`^nibfin-job-[0-9a-f]{16}-${jobId}$`));
    }
  });

  it("never touches another connection's container with the same job id", async () => {
    const h = await harness({ connection: "acme" });
    const others = [
      containerName(jobId, h.settings),
      containerName(jobId, h.settings, "beta"),
    ];
    for (const name of others) {
      h.world.containers.set(name, { running: true, exitCode: 0 });
    }
    // A stop of an id this connection does not know is acked, and removes nothing else.
    await h.host.stop(jobId);
    assert.deepEqual(h.done, [[jobId, "JOB_STOPPED"]]);
    // A job with that id starts a container of its own instead of re-attaching.
    h.host.handle(stageJob);
    await h.host.idle();
    const own = containerName(jobId, h.settings, "acme");
    const [run] = h.runs();
    assert.equal(run.args[run.args.indexOf("--name") + 1], own);
    assert.deepEqual([...h.world.containers.keys()], others);
    for (const { args } of h.podman.calls) {
      assert.ok(others.every((name) => !args.includes(name)), args.join(" "));
    }
    assert.deepEqual(await readUsage(h.dir).then((usage) =>
      usage.connections.map(({ id, jobs }) => [id, jobs.length])), [["acme", 1]]);
  });

  it("runs no job but a verification stage", async () => {
    const h = await harness({ connection: "acme" });
    h.host.handle(agentJob);
    h.host.handle(routeJob);
    await settle();
    assert.deepEqual(h.done, [[jobId, "JOB_INVALID"], [otherJobId, "JOB_INVALID"]]);
    assert.deepEqual(h.podman.calls, []);
    assert.match(h.lines.join("\n"), /takes only verification stages/);
  });

  it("gives a stage of it no login volume", async () => {
    const { settings } = await harness();
    const args = runArgs(stageJob, settings, "/j", digestImage, undefined, "acme");
    assert.ok(args.includes(`${settings.dir}/connections/acme/tools:/nibfin/tools:z`));
    assert.doesNotMatch(args.join(" "), /nibfin-tools|nibfin-home/);
  });
});

const record = (extra: object) => ({
  job: jobId,
  startedAt: new Date(now).toISOString(),
  endedAt: new Date(now).toISOString(),
  ...extra,
});

describe("usage records", () => {
  it("records each agent and verification job, and no light job", async () => {
    const h = await harness();
    h.host.handle(agentJob);
    await h.host.idle();
    h.host.handle(routeJob);
    await h.host.idle();
    h.host.handle(secondStage);
    await h.host.idle();
    assert.deepEqual(await readUsage(h.dir), { connections: [{ jobs: [
      record({ kind: "agent" }),
      record({ job: otherJobId, kind: "verification" }),
    ].map(({ job, kind, startedAt, endedAt }: Record<string, string>) =>
      ({ job, kind, startedAt, endedAt })) }] });
    const text = await readFile(join(h.dir, "usage.jsonl"), "utf8");
    assert.doesNotMatch(text, /octo|app|ghs_|verify-run/);
  });

  it("takes the container's times and counts a redo once", async () => {
    const h = await harness({ connection: "acme" });
    h.world.inspected = { State: {
      StartedAt: "2026-11-30T10:00:00Z", FinishedAt: "2026-11-30T10:05:00Z",
    } };
    await writeFile(join(h.dir, "usage.jsonl"), `${JSON.stringify(record(
      { connection: "acme", kind: "verification" }))}\nnot JSON\n`);
    h.doneFailures.push(new Error("offline"));
    h.host.handle(stageJob);
    await h.host.idle();
    h.host.continueHeld();
    await h.host.idle();
    const lines = (await readFile(join(h.dir, "usage.jsonl"), "utf8")).split("\n");
    assert.equal(lines.filter((line) => line.startsWith("{")).length, 2);
    assert.deepEqual(await readUsage(h.dir), { connections: [{ id: "acme", jobs: [{
      job: jobId,
      kind: "verification",
      startedAt: "2026-11-30T10:00:00.000Z",
      endedAt: "2026-11-30T10:05:00.000Z",
    }] }] });
  });

  it("records a stopped job whose container goes, also one it no longer knows",
    async () => {
      const h = await harness();
      const gate = await running(h);
      await h.host.stop(jobId);
      gate.release();
      await h.host.idle();
      h.world.containers.set(`nibfin-job-${otherJobId}`,
        { running: true, exitCode: 0 });
      h.world.inspected = {
        State: { StartedAt: "2026-11-30T10:00:00Z", FinishedAt: "0001-01-01T00:00:00Z" },
        Config: { Labels: {
          "io.github.taco3064.nibfin.stage": "deliver",
          "io.github.taco3064.nibfin.provider": "claude",
        } },
      };
      await h.host.stop(otherJobId);
      const [{ jobs }] = (await readUsage(h.dir)).connections;
      assert.deepEqual(jobs.map(({ job, kind }) => [job, kind]),
        [[jobId, "verification"], [otherJobId, "agent"]]);
      assert.equal(jobs[1].startedAt, "2026-11-30T10:00:00.000Z");
      assert.equal(jobs[1].endedAt, new Date(now).toISOString());
      // Without times of its own it is recorded at the time of the stop.
      const third = "2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e";
      h.world.containers.set(`nibfin-job-${third}`, { running: true, exitCode: 0 });
      h.world.inspected = { Config: { Labels: {
        "io.github.taco3064.nibfin.verify-stage": "test",
      } } };
      await h.host.stop(third);
      const [after] = (await readUsage(h.dir)).connections;
      assert.equal(after.jobs[2].startedAt, new Date(now).toISOString());
    });

  it("runs the job when the record cannot be written", async () => {
    const h = await harness();
    await mkdir(join(h.dir, "usage.jsonl"));
    h.host.handle(stageJob);
    await h.host.idle();
    assert.deepEqual(h.done, [[jobId, "success"]]);
    assert.match(h.lines.join("\n"), /no usage record: .*EISDIR/);
  });

  it("has none before the first job and fails on a file it cannot read", async () => {
    const h = await harness();
    assert.deepEqual(await readUsage(h.dir), { connections: [] });
    await writeFile(join(h.dir, "file"), "");
    await assert.rejects(readUsage(join(h.dir, "file")), { code: "ENOTDIR" });
  });

  it("reads what Podman says of a container", async () => {
    const replies = [
      { exitCode: 125 },
      { exitCode: 0, stdout: "[{}]" },
      { exitCode: 0, stdout: JSON.stringify([{ Config: { Labels: {
        "io.github.taco3064.nibfin.verify-stage": "test",
      } } }]) },
    ];
    const podman = new Podman(async (request) => {
      const reply = replies.shift()!;
      request.stdout.write(reply.stdout ?? "");
      return Promise.resolve({ exitCode: reply.exitCode, signal: null });
    }, {});
    assert.equal(await podman.ran("c"), undefined);
    assert.deepEqual(await podman.ran("c"),
      { startedAt: undefined, finishedAt: undefined, kind: undefined });
    assert.equal((await podman.ran("c"))?.kind, "verification");
  });
});
