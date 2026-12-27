// The jobs of a hosting connection whose Worker says that the station is limited to
// repositories and may run their agent jobs.
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { agentJob, harness, routeJob, sha, token } from "./drive-host.test.ts";
import { HostError } from "./errors.ts";
import { jobId, otherJobId } from "./fixtures.test.ts";
import type { HostJob } from "./job.ts";
import { containerName } from "./podman.ts";

const acme = {
  id: "acme", worker: "https://acme.example", installation: 5, user: 7,
};
const beta = { ...acme, id: "beta", installation: 6, user: 8 };
/** A station whose only connection is `acme`. */
const alone = { worker: undefined, connections: [acme] };

const stageJob: HostJob = {
  id: otherJobId,
  repo: "octo/app",
  stage: "verify",
  writers: [],
  unconditional: true,
  verifyStage: { stage: "test", target: sha },
};

type Harness = Awaited<ReturnType<typeof harness>>;

/** `acme`'s host on a station with `settings`, after the Worker's answer or not. */
async function limited(settings: object = alone, answered = true) {
  const h = await harness({ settings, connection: "acme" });
  if (answered) {
    h.access.answer(true);
  }
  return h;
}

const usage = async (h: Harness) =>
  (await readFile(join(h.dir, "usage.jsonl"), "utf8")).trim().split("\n")
    .map((line) => JSON.parse(line) as Record<string, string>)
    .map(({ connection, job, kind, startedAt, endedAt }) => {
      assert.ok(startedAt !== undefined && endedAt !== undefined);
      return [connection, job, kind];
    });

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

const refused = (code: string) => new HostError(code, "refused by the Worker");

describe("a limited hosting connection alone on its station", () => {
  for (const stage of ["scope", "shape", "deliver", "review", "repair"] as const) {
    it(`runs a ${stage} job with the station's login and records it`, async () => {
      const h = await limited();
      h.host.handle({ ...agentJob, stage });
      await h.host.idle();
      assert.deepEqual(h.done, [[jobId, "success"]]);
      const [{ args }] = h.runs();
      const base = join(h.dir, "connections", "acme");
      assert.ok(args.includes("nibfin-home-claude:/nibfin/home"));
      assert.ok(args.includes(`${base}/tools:/nibfin/tools:z`));
      assert.ok(args.includes(`${base}/jobs/${jobId}/workspace:/workspace:Z`));
      assert.ok(args.includes("claude-opus-5-5"));
      assert.doesNotMatch(args.join(" "), /nibfin-tools/);
      assert.match(await readFile(join(base, "logs", `${jobId}.log`), "utf8"),
        /Reported success/);
      assert.deepEqual(await usage(h), [["acme", jobId, "agent"]]);
    });
  }

  it("runs light jobs and verification stages without a login", async () => {
    const h = await limited();
    h.host.handle(routeJob);
    await h.host.idle();
    h.host.handle(stageJob);
    await h.host.idle();
    assert.deepEqual(h.done, [[otherJobId, "success"], [otherJobId, "success"]]);
    for (const { args } of h.runs()) {
      assert.doesNotMatch(args.join(" "), /nibfin-home/);
    }
    assert.deepEqual(await usage(h), [["acme", otherJobId, "verification"]]);
  });

  it("reports a login that is missing, or ends during a job, as for any", async () => {
    const h = await limited();
    const gate = h.gate("podman wait");
    h.world.exitCode = 1;
    h.host.handle(agentJob);
    await gate.entered;
    const out = join(h.dir, "connections", "acme", "jobs", jobId, "out");
    await mkdir(out, { recursive: true });
    await writeFile(join(out, "result.json"), '{"code":"AGENT_LOGIN_REQUIRED"}');
    gate.release();
    await h.host.idle();
    assert.deepEqual(h.done, [[jobId, "AGENT_LOGIN_REQUIRED"]]);
    assert.equal(h.reports.length, 1);
    // Verification stages continue, as they use no login.
    h.world.exitCode = 0;
    h.host.handle(stageJob);
    await h.host.idle();
    assert.deepEqual(h.done.at(-1), [otherJobId, "success"]);
  });
});

describe("a hosting connection without the Worker's answer", () => {
  it("runs verification stages only", async () => {
    const h = await limited(alone, false);
    assert.equal(h.access.answer(false), false);
    h.host.handle(agentJob);
    await settle();
    h.host.handle(routeJob);
    await settle();
    assert.deepEqual(h.done, [[jobId, "JOB_INVALID"], [otherJobId, "JOB_INVALID"]]);
    assert.deepEqual(h.runs(), []);
    h.host.handle(stageJob);
    await h.host.idle();
    assert.deepEqual(h.done.at(-1), [otherJobId, "success"]);
  });
});

describe("a limited hosting connection beside another connection", () => {
  const stations = {
    "an own connection": { connections: [acme] },
    "a second limited connection": { worker: undefined, connections: [acme, beta] },
  };
  for (const [name, settings] of Object.entries(stations)) {
    it(`leaves agent jobs at the Worker with ${name}`, async () => {
      const h = await limited(settings);
      h.host.handle(agentJob);
      await h.host.idle();
      // Not acked, so the Worker keeps it, and neither listed nor given a place.
      assert.deepEqual(h.done, []);
      assert.deepEqual(h.host.jobs(), []);
      assert.deepEqual(h.podman.calls, []);
      assert.match(h.lines.join("\n"),
        new RegExp(`job ${jobId}: HOST_LOGIN_SHARED`));
      h.host.handle(routeJob);
      await h.host.idle();
      h.host.handle(stageJob);
      await h.host.idle();
      assert.deepEqual(h.done, [[otherJobId, "success"], [otherJobId, "success"]]);
    });
  }

  it("runs every job of the station owner's connection", async () => {
    const h = await harness({ settings: { connections: [acme] } });
    h.host.handle(agentJob);
    await h.host.idle();
    assert.deepEqual(h.done, [[jobId, "success"]]);
    assert.equal(h.access.answer(true), false);
    assert.equal(h.access.code, undefined);
  });
});

describe("a restart while an agent job runs", () => {
  const label = (name: string) => `io.github.taco3064.nibfin.${name}`;
  const listed = [{ Labels: {
    [label("job")]: jobId,
    [label("repo")]: "octo/app",
    [label("issue")]: "7",
    [label("stage")]: "deliver",
    [label("provider")]: "claude",
  } }];

  for (const [name, settings] of [
    ["before the Worker answers", alone],
    ["after another connection was added", { connections: [acme] }],
  ] as const) {
    it(`takes the job up again ${name}, and finishes it once`, async () => {
      const h = await limited(settings, false);
      h.world.exited = listed;
      h.world.containers.set(containerName(jobId, h.settings, "acme"),
        { running: true, exitCode: 0 });
      const gate = h.gate("podman wait");
      await h.host.sweep();
      await gate.entered;
      assert.deepEqual(h.host.jobs().map(({ id, state }) => [id, state]),
        [[jobId, "running"]]);
      // The Worker's replay of it is never refused.
      h.access.answer(true);
      h.host.handle(agentJob);
      gate.release();
      await h.host.idle();
      assert.deepEqual(h.done, [[jobId, "success"]]);
      assert.deepEqual(h.runs(), []);
      assert.deepEqual(await usage(h), [["acme", jobId, "agent"]]);
    });
  }
});

describe("a repository no longer registered for the station", () => {
  for (const call of ["token", "proposal"] as const) {
    it(`ends a job refused at the ${call} call, and frees its place`, async () => {
      const h = await limited();
      (call === "token" ? h.tokens : h.proposals).push(refused("REPO_NOT_SERVED"));
      h.host.handle(agentJob);
      await h.host.idle();
      assert.deepEqual(h.done, [[jobId, "REPO_NOT_SERVED"]]);
      assert.deepEqual(h.host.jobs(), []);
      assert.deepEqual(h.runs(), []);
      const log = join(h.dir, "connections", "acme", "logs", `${jobId}.log`);
      assert.match(await readFile(log, "utf8"),
        /no longer registered for this station/);
    });
  }

  it("acks a job that already has a result with that result", async () => {
    const h = await limited();
    h.tokens.push(token("ghs_one", 0), refused("REPO_NOT_SERVED"));
    h.world.exitCode = 1;
    h.host.handle(agentJob);
    await h.host.idle();
    assert.deepEqual(h.done, [[jobId, "JOB_FAILED"]]);
    assert.deepEqual(h.reports, []);
  });
});
