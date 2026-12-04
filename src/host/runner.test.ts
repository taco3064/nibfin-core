import assert from "node:assert/strict";
import { access, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { makeTempDir } from "../agent/fake-cli.test.ts";
import type { ActingClient } from "../github/client.ts";
import type { GitCall } from "../stages/git.ts";
import { HostError } from "./errors.ts";
import {
  digestImage,
  fakePodman,
  jobId,
  otherJobId,
  type PodmanReply,
  settingsJson,
} from "./fixtures.test.ts";
import { type HostJob, InvalidJob } from "./job.ts";
import type { JobSocketDeps } from "./job-socket.ts";
import { Podman } from "./podman.ts";
import { Host } from "./runner.ts";
import { parseSettings } from "./settings.ts";
import { buildStatus } from "./status.ts";
import { type JobToken, WorkerCallError } from "./worker-api.ts";

const sha = "c".repeat(40);
const now = Date.parse("2026-11-30T12:00:00Z");
const token = (value = "ghs_one", expiresAt = now + 3600_000): JobToken => ({
  token: value,
  expiresAt,
  bot: { login: "nibfin-octo[bot]", id: 99 },
});

const agentJob: HostJob = {
  id: jobId, repo: "octo/app", issue: 7, stage: "deliver", reason: "review",
  provider: "claude", writers: ["octo"], unconditional: false,
};
const routeJob: HostJob = {
  id: otherJobId, repo: "octo/app", sha, stage: "route", writers: [],
  unconditional: true,
};

type TokenReply = JobToken | Error;

/** The Podman service, the Worker and GitHub as one fake world. */
async function harness(options: { settings?: object } = {}) {
  const dir = await makeTempDir("host-runner-");
  const json = JSON.stringify({ ...settingsJson, ...options.settings });
  const settings = parseSettings(dir, json);
  const world = {
    containers: new Map<string, { running: boolean; exitCode: number }>(),
    pullFailures: 0,
    startFails: false,
    exitCode: 0,
    stateFails: false,
    waitFails: false,
    waitRejects: false,
    staleImage: false,
    reportWrote: true,
    removeFails: false,
    exited: [] as unknown[],
  };
  const answer = (args: readonly string[]): PodmanReply => {
    const name = args.at(-1)!;
    switch (args[0]) {
      case "container":
        if (world.stateFails) {
          return { exitCode: 125, stderr: "cannot connect to Podman\n" };
        }
        if (args[1] === "exists") {
          return { exitCode: world.containers.has(name) ? 0 : 1 };
        }
        {
          const c = world.containers.get(name)!;
          return { exitCode: 0, stdout: `${c.running} ${c.exitCode}\n` };
        }
      case "pull":
        if (world.pullFailures > 0) {
          world.pullFailures -= 1;
          return { exitCode: 125, stderr: "Error: unexpected EOF\n" };
        }
        return { exitCode: 0 };
      case "image":
        if (args[1] === "rm") {
          return { exitCode: 1 };
        }
        return { exitCode: 0, stdout: args[1] === "inspect" ? "sha256:ddd\n" : "" };
      case "images":
        return {
          exitCode: 0,
          stdout: world.staleImage ? "eee5 ghcr.io/taco3064/nibfin" : "",
        };
      case "run": {
        if (world.startFails) {
          return { exitCode: 125, stderr: "Error: crun: cgroup ghs_one\n" };
        }
        const container = args[args.indexOf("--name") + 1];
        world.containers.set(container, { running: false, exitCode: world.exitCode });
        return { exitCode: 0, stdout: "abc\n" };
      }
      case "logs":
        return { exitCode: 0, stdout: "container says hi\n" };
      case "wait":
        return world.waitFails
          ? { exitCode: 125, stderr: "lost\n" }
          : { exitCode: 0, stdout: `${world.containers.get(name)!.exitCode}\n` };
      case "rm":
        if (world.removeFails) {
          return { exitCode: 125, stderr: "busy\n" };
        }
        world.containers.delete(name);
        return { exitCode: 0 };
      default:
        return { exitCode: 0, stdout: JSON.stringify(world.exited) };
    }
  };
  const fake = fakePodman(answer);
  const podman = {
    calls: fake.calls,
    run: (request: Parameters<typeof fake.run>[0]) =>
      world.waitRejects && request.args[0] === "wait"
        ? Promise.reject(new Error("podman wait: connection lost"))
        : fake.run(request),
  };
  const tokens: TokenReply[] = [];
  const done: Array<[string, string]> = [];
  const doneFailures: Error[] = [];
  const tokenCalls: string[] = [];
  const gitCalls: GitCall[] = [];
  let gitFails = false;
  const reports: unknown[][] = [];
  const reportFailures: Error[] = [];
  // What GitHub answers the REST read of an Issue: it exists unless a test says not.
  let issueAnswer: Error | { status: number; data: unknown } =
    { status: 200, data: { state: "open" } };
  const issueReads: unknown[] = [];
  let connectFails = false;
  const sockets: Array<{ path: string; deps: JobSocketDeps; closed: boolean }> = [];
  const workerCalls: unknown[][] = [];
  let socketFails = false;
  const lines: string[] = [];
  let keyRefused = 0;
  let changes = 0;
  const host = new Host({
    settings,
    worker: {
      token: async (id) => {
        tokenCalls.push(id);
        await Promise.resolve();
        const next = tokens.shift() ?? token();
        if (next instanceof Error) {
          throw next;
        }
        return next;
      },
      done: async (id, result) => {
        await Promise.resolve();
        const failure = doneFailures.shift();
        if (failure !== undefined) {
          throw failure;
        }
        done.push([id, result]);
      },
      call: (...args) => {
        workerCalls.push(args);
        return Promise.resolve({ status: 200, body: {} });
      },
    },
    podman: new Podman(podman.run, { PATH: "/bin", CONTAINER_HOST: "unix:///p.sock" }),
    git: (call) => {
      gitCalls.push(call);
      return Promise.resolve(gitFails
        ? { exitCode: 128, stdout: "", stderr: "fatal: auth ghs_one failed\n" }
        : { exitCode: 0, stdout: "", stderr: "" });
    },
    connect: (value, login) => {
      if (connectFails) {
        return Promise.reject(new Error("connect refused"));
      }
      const request = (route: string, parameters: unknown) => {
        issueReads.push([route, parameters]);
        return issueAnswer instanceof Error
          ? Promise.reject(issueAnswer)
          : Promise.resolve(issueAnswer);
      };
      return Promise.resolve(
        { token: value, actor: { login, id: 99 }, request } as unknown as ActingClient,
      );
    },
    report: async (...args) => {
      reports.push(args);
      args[5]("report step");
      await Promise.resolve();
      const failure = reportFailures.shift();
      if (failure !== undefined) {
        throw failure;
      }
      return world.reportWrote;
    },
    openSocket: (path, deps) => {
      if (socketFails) {
        return Promise.reject(new Error("EADDRINUSE"));
      }
      const socket = { path, deps, closed: false };
      sockets.push(socket);
      return Promise.resolve({
        close: () => {
          socket.closed = true;
          return Promise.resolve();
        },
      });
    },
    wait: () => Promise.resolve(),
    now: () => now,
    log: (line) => lines.push(line),
    onKeyRefused: () => {
      keyRefused += 1;
    },
    onChange: () => {
      changes += 1;
    },
  });
  const runs = () => podman.calls.filter((c) => c.args[0] === "run");
  const log = (id: string) => readFile(join(dir, "logs", `${id}.log`), "utf8");
  return {
    dir, settings, world, host, podman, runs, tokens, tokenCalls, done, doneFailures,
    gitCalls, reports, reportFailures, sockets, workerCalls, lines, log,
    setGitFails: (value: boolean) => (gitFails = value),
    setSocketFails: (value: boolean) => (socketFails = value),
    issueReads,
    setIssueAnswer: (value: typeof issueAnswer) => (issueAnswer = value),
    setConnectFails: (value: boolean) => (connectFails = value),
    keyRefused: () => keyRefused,
    changes: () => changes,
  };
}

const allArgs = (h: Awaited<ReturnType<typeof harness>>) =>
  h.podman.calls.flatMap((c) => c.args).join(" ");

async function exists(path: string): Promise<boolean> {
  return access(path).then(() => true, () => false);
}

describe("Host: running a job", () => {
  it("runs an agent job like the stage template and acks success", async () => {
    const h = await harness();
    h.host.handle(agentJob);
    h.host.handle(agentJob);
    await h.host.idle();
    const jobDir = join(h.dir, "jobs", jobId);
    assert.equal(h.runs().length, 1);
    assert.deepEqual(h.runs()[0].args, [
      "run", "--detach",
      "--name", `nibfin-job-${jobId}`,
      "--userns=keep-id:uid=1000,gid=1000",
      "--label", "io.github.taco3064.nibfin.repo=octo/app",
      "--label", "io.github.taco3064.nibfin.issue=7",
      "--label", `io.github.taco3064.nibfin.job=${jobId}`,
      "--label", "io.github.taco3064.nibfin.stage=deliver",
      "--label", "io.github.taco3064.nibfin.provider=claude",
      "--label", "io.github.taco3064.nibfin.user=42",
      "--volume", `${jobDir}/out:/nibfin/out:Z`,
      "--env", "NIBFIN_GITHUB_TOKEN",
      "--env", "NIBFIN_GITHUB_BOT",
      "--env", "NIBFIN_JOB",
      "--env", "NIBFIN_HOST_SOCKET=/nibfin/out/host.sock",
      "--pids-limit", "4096", "--memory", "3g", "--cpus", "4",
      "--cgroup-conf", "memory.high=2560m",
      "--volume", `${jobDir}/workspace:/workspace:Z`,
      "--volume", "nibfin-home-claude:/nibfin/home",
      "--volume", "nibfin-tools:/nibfin/tools",
      "--env", "NIBFIN_NEXT_FILE=/nibfin/out/next.json",
      "--env", "NIBFIN_AGENT_HOME=/nibfin/home",
      "--env", "NIBFIN_WORKSPACE=/workspace",
      "--env", "NIBFIN_TOOL_CACHE=/nibfin/tools",
      "--env", "NIBFIN_MEMORY_REQUIRED=3g",
      digestImage, "nibfin", "run", "--stage", "deliver", "--repo", "octo/app",
      "--issue", "7", "--provider", "claude", "--model", "claude-opus-5-5",
      "--reason", "review",
    ]);
    const { env } = h.runs()[0];
    assert.equal(env.NIBFIN_GITHUB_TOKEN, "ghs_one");
    assert.equal(env.NIBFIN_GITHUB_BOT, "nibfin-octo[bot]");
    assert.deepEqual(JSON.parse(env.NIBFIN_JOB!), agentJob);
    assert.equal(env.CONTAINER_HOST, "unix:///p.sock");
    // The token and the Podman socket stay out of every argument.
    assert.doesNotMatch(allArgs(h), /ghs_one|p\.sock|privileged/);
    // Every other podman call runs without the token.
    for (const call of h.podman.calls.filter((c) => c.args[0] !== "run")) {
      assert.equal(call.env.NIBFIN_GITHUB_TOKEN, undefined);
    }
    assert.deepEqual(h.gitCalls[0].args, [
      "-c", "core.hooksPath=/dev/null", "-c", "credential.helper=",
      "clone", "--quiet", "--depth", "1", "--no-tags", "--template=",
      "https://github.com/octo/app.git", `${jobDir}/workspace`,
    ]);
    assert.equal(h.gitCalls[0].env.GIT_CONFIG_KEY_0,
      "http.https://github.com/.extraheader");
    assert.match(h.gitCalls[0].env.GIT_CONFIG_VALUE_0!, /^AUTHORIZATION: basic /);
    assert.equal(h.gitCalls[0].env.GIT_TERMINAL_PROMPT, "0");
    assert.equal(h.gitCalls[0].cwd, jobDir);
    assert.deepEqual(h.podman.calls.map((c) => c.args[0]), [
      "container", "pull", "image", "images", "image", "run", "logs", "wait", "rm",
    ]);
    assert.deepEqual(h.done, [[jobId, "success"]]);
    assert.deepEqual(h.reports, []);
    assert.equal(h.sockets[0].path, `${jobDir}/out/host.sock`);
    assert.equal(h.sockets[0].closed, true);
    assert.equal(await exists(jobDir), false);
    assert.deepEqual(h.host.jobs(), []);
    const log = await h.log(jobId);
    assert.match(log, /Got a job token for octo\/app as nibfin-octo\[bot\]/);
    assert.match(log, /container says hi\n/);
    assert.match(log, /Reported success to the Worker/);
    assert.ok(h.changes() > 0);
  });

  it("relays the job socket's Worker calls", async () => {
    const h = await harness();
    h.host.handle(agentJob);
    await h.host.idle();
    const { deps } = h.sockets[0];
    assert.deepEqual(deps.job, agentJob);
    await deps.call("POST", "/jobs", { a: 1 });
    // A request served after the job ended logs nothing.
    deps.log("socket line");
    assert.deepEqual(h.workerCalls, [["POST", "/jobs", { a: 1 }]]);
    assert.doesNotMatch(await h.log(jobId), /socket line/);
  });

  it("runs route and finish jobs without slots, a checkout or limits", async () => {
    const h = await harness({ settings: { image: "ghcr.io/taco3064/nibfin:main" } });
    h.host.handle(routeJob);
    const finish = { ...agentJob, id: "2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e",
      stage: "finish" as const, provider: undefined, reason: undefined };
    h.host.handle(finish);
    assert.equal(h.host.jobs().length, 2);
    await h.host.idle();
    const route = h.runs().find((r) => r.args.includes("route"))!.args;
    const fin = h.runs().find((r) => r.args.includes("finish"))!.args;
    const ref = "ghcr.io/taco3064/nibfin@sha256:ddd";
    assert.deepEqual(route.slice(route.indexOf(ref)),
      [ref, "nibfin", "route", "--repo", "octo/app", "--sha", sha]);
    assert.ok(route.includes(`io.github.taco3064.nibfin.sha=${sha}`));
    assert.deepEqual(fin.slice(fin.indexOf(ref) - 2), [
      "--env", "NIBFIN_NEXT_FILE=/nibfin/out/next.json", ref, "nibfin", "run",
      "--stage", "finish", "--repo", "octo/app", "--issue", "7",
    ]);
    assert.doesNotMatch(allArgs(h), /--memory|:\/workspace|nibfin-home/);
    assert.deepEqual(h.gitCalls, []);
    assert.equal(h.podman.calls.filter((c) => c.args[0] === "images").length, 0);
    assert.equal(h.done.length, 2);
  });

  it("leaves the limits out when they are off and still checks memory", async () => {
    const h = await harness({ settings: {
      limits: { enabled: false, memory: "6g" },
      providers: { codex: { slots: 1 } },
    } });
    h.host.handle({ ...agentJob, provider: "codex", reason: undefined });
    await h.host.idle();
    const args = h.runs()[0].args;
    assert.doesNotMatch(args.join(" "), /--pids-limit|--memory |--cpus|--cgroup-conf/);
    assert.ok(args.includes("NIBFIN_MEMORY_REQUIRED=6g"));
    assert.deepEqual(args.slice(-2), ["--provider", "codex"]);
  });
});

describe("Host: failures", () => {
  it("retries a failing pull 3 times, then reports it once with the job id", async () => {
    const h = await harness();
    h.world.pullFailures = 4;
    h.host.handle(agentJob);
    await h.host.idle();
    assert.equal(h.podman.calls.filter((c) => c.args[0] === "pull").length, 4);
    assert.equal(h.runs().length, 0);
    assert.equal(h.reports.length, 1);
    const [client, issue, stage, cause, run] = h.reports[0] as
      [{ actor: { login: string } }, unknown, string, StageErrorLike, string];
    assert.equal(client.actor.login, "nibfin-octo[bot]");
    assert.deepEqual(issue, { owner: "octo", repo: "app", number: 7 });
    assert.equal(stage, "deliver");
    assert.equal(cause.code, "STAGE_IMAGE_PULL_FAILED");
    assert.equal(run, `job ${jobId}`);
    assert.deepEqual(h.done, [[jobId, "STAGE_IMAGE_PULL_FAILED"]]);
    const log = await h.log(jobId);
    assert.match(log, /retry 3 of 3/);
    assert.match(log, /Error: unexpected EOF/);
    assert.match(log, /Added pending to the Issue/);
  });

  it("keeps Podman's error when the container does not start", async () => {
    const h = await harness();
    h.world.startFails = true;
    h.host.handle(agentJob);
    await h.host.idle();
    const cause = h.reports[0][3] as StageErrorLike & { cause?: { stderr?: string } };
    assert.equal(cause.code, "HOST_CONTAINER_START_FAILED");
    assert.match(cause.message, /Error: crun: cgroup \*\*\*/);
    assert.doesNotMatch(cause.message, /ghs_one/);
    assert.doesNotMatch(String(cause.cause?.stderr), /ghs_one/);
    assert.deepEqual(h.done, [[jobId, "HOST_CONTAINER_START_FAILED"]]);
    assert.equal(h.sockets[0].closed, true);
    const log = await h.log(jobId);
    assert.match(log, /Error: crun: cgroup \*\*\*/);
    assert.doesNotMatch(log, /ghs_one/);
  });

  it("reports a non-zero exit as JOB_FAILED without a cause", async () => {
    const h = await harness();
    h.world.exitCode = 1;
    h.host.handle(agentJob);
    await h.host.idle();
    assert.equal(h.reports[0][3], undefined);
    assert.deepEqual(h.done, [[jobId, "JOB_FAILED"]]);
  });

  it("reports a checkout failure with Git's error, token masked", async () => {
    const h = await harness();
    h.setGitFails(true);
    h.host.handle(agentJob);
    await h.host.idle();
    assert.deepEqual(h.done, [[jobId, "STAGE_GIT_FAILED"]]);
    const cause = h.reports[0][3] as StageErrorLike;
    assert.match(cause.message, /git clone octo\/app failed: fatal: auth \*\*\* failed/);
    assert.doesNotMatch(await h.log(jobId), /ghs_one/);
  });

  it("fails an agent job whose provider this host does not have", async () => {
    const h = await harness();
    h.host.handle({ ...agentJob, provider: "scripted2" });
    h.host.handle({ ...agentJob, id: otherJobId, provider: undefined });
    await h.host.idle();
    assert.deepEqual(h.done.map(([, result]) => result),
      ["HOST_PROVIDER_UNKNOWN", "HOST_PROVIDER_UNKNOWN"]);
    assert.match(await h.log(otherJobId), /no \(none\) provider/);
  });

  it("writes nothing for a failed commit job", async () => {
    const h = await harness();
    h.world.exitCode = 3;
    h.host.handle(routeJob);
    await h.host.idle();
    assert.deepEqual(h.reports, []);
    assert.deepEqual(h.done, [[otherJobId, "JOB_FAILED"]]);
  });

  it("reports a Podman service it cannot reach", async () => {
    const h = await harness();
    h.world.stateFails = true;
    h.host.handle(agentJob);
    await h.host.idle();
    assert.deepEqual(h.done, [[jobId, "HOST_PODMAN_FAILED"]]);
  });

  it("holds a job whose report fails and reports it once on the next event", async () => {
    const h = await harness();
    h.world.exitCode = 1;
    h.reportFailures.push(new HostError("GITHUB_WRITE_UNCONFIRMED", "no"));
    h.host.handle(agentJob);
    await h.host.idle();
    assert.deepEqual(h.done, []);
    assert.deepEqual(h.host.jobs().map(({ state, code }) => ({ state, code })),
      [{ state: "held", code: "GITHUB_WRITE_UNCONFIRMED" }]);
    h.host.continueHeld();
    await h.host.idle();
    assert.equal(h.runs().length, 1);
    assert.equal(h.reports.length, 2);
    assert.deepEqual(h.done, [[jobId, "JOB_FAILED"]]);
    assert.match(h.lines.join("\n"), /held with GITHUB_WRITE_UNCONFIRMED/);
  });

  it("holds a job whose report fails without a code", async () => {
    const h = await harness();
    h.world.exitCode = 1;
    h.reportFailures.push(new Error("socket hang up"));
    h.host.handle(agentJob);
    await h.host.idle();
    assert.equal(h.host.jobs()[0].code, "GITHUB_UNAVAILABLE");
  });

  it("mints a fresh token for a report when the job's token is about to expire",
    async () => {
      const h = await harness();
      h.world.exitCode = 1;
      h.tokens.push(token("ghs_old", now + 60_000), token("ghs_new"));
      h.host.handle(agentJob);
      await h.host.idle();
      assert.equal(h.tokenCalls.length, 2);
      assert.equal((h.reports[0][0] as { token: string }).token, "ghs_new");
    });
});

/** The error Octokit throws for GitHub's answer `status` with `message`. */
function answered(status: number, message: string, headers = {}): Error {
  return Object.assign(new Error(message), {
    status,
    response: { status, headers, data: { message } },
  });
}

const deleted = () => answered(410, "This issue was deleted");
const unread = () =>
  new HostError("GITHUB_READ_FAILED", "read octo/app#7: read failed (GraphQL)");

describe("Host: a failed job of a deleted Issue", () => {
  const finishJob: HostJob = {
    ...agentJob, stage: "finish", provider: undefined, reason: undefined,
  };
  const issueRoute: HostJob = { ...finishJob, stage: "route" };

  for (const job of [agentJob, finishJob, issueRoute]) {
    it(`acks a failed ${job.stage} job with its own result and cleans up`, async () => {
      const h = await harness();
      h.world.exitCode = 1;
      h.reportFailures.push(unread());
      h.setIssueAnswer(deleted());
      h.host.handle(job);
      await h.host.idle();
      assert.deepEqual(h.done, [[jobId, "JOB_FAILED"]]);
      assert.deepEqual(h.host.jobs(), []);
      assert.equal(h.world.containers.size, 0);
      assert.equal(await exists(join(h.dir, "jobs", jobId)), false);
      assert.deepEqual(h.issueReads, [[
        "GET /repos/{owner}/{repo}/issues/{issue_number}",
        { owner: "octo", repo: "app", issue_number: 7,
          request: { redirect: "manual" } },
      ]]);
      const log = await h.log(jobId);
      assert.match(log, /The container exited with code 1/);
      assert.equal(log.match(/GITHUB_READ_FAILED: read octo\/app#7/g)?.length, 1);
      assert.match(log,
        /The Issue is deleted, so no pending could be added for JOB_FAILED/);
      assert.match(log, /Reported JOB_FAILED to the Worker/);
      assert.doesNotMatch(log, /Held with/);
    });
  }

  it("keeps the original cause and its code, and frees the slot", async () => {
    const h = await harness();
    h.world.pullFailures = 4;
    h.reportFailures.push(unread());
    h.setIssueAnswer(deleted());
    const busy = () => buildStatus(
      h.settings, { state: "connected", since: "" }, h.host.jobs(), now,
    ).slots.claude.busy;
    h.host.handle(agentJob);
    assert.equal(busy(), 1);
    await h.host.idle();
    assert.equal(busy(), 0);
    assert.deepEqual(h.done, [[jobId, "STAGE_IMAGE_PULL_FAILED"]]);
    const log = await h.log(jobId);
    assert.match(log, /STAGE_IMAGE_PULL_FAILED/);
    assert.match(log, /no pending could be added for STAGE_IMAGE_PULL_FAILED/);
  });

  it("ends a held job once its Issue is deleted, without running it again", async () => {
    const h = await harness();
    h.world.exitCode = 1;
    h.reportFailures.push(unread(), unread());
    h.host.handle(agentJob);
    await h.host.idle();
    assert.equal(h.host.jobs()[0].code, "GITHUB_READ_FAILED");
    h.setIssueAnswer(deleted());
    h.host.continueHeld();
    await h.host.idle();
    assert.equal(h.runs().length, 1);
    assert.deepEqual(h.done, [[jobId, "JOB_FAILED"]]);
    assert.deepEqual(h.host.jobs(), []);
  });

  it("ends a job sent again to a host that finds its exited container", async () => {
    const h = await harness();
    h.world.containers.set(`nibfin-job-${jobId}`, { running: false, exitCode: 2 });
    h.reportFailures.push(unread());
    h.setIssueAnswer(deleted());
    h.host.handle(agentJob);
    await h.host.idle();
    assert.equal(h.runs().length, 0);
    assert.deepEqual(h.done, [[jobId, "JOB_FAILED"]]);
    assert.equal(h.world.containers.size, 0);
  });

  it("holds a failed done and sends it again without a second report", async () => {
    const h = await harness();
    h.world.exitCode = 1;
    h.reportFailures.push(unread());
    h.setIssueAnswer(deleted());
    h.doneFailures.push(new HostError("HOST_WORKER_UNREACHABLE", "down"));
    h.host.handle(agentJob);
    await h.host.idle();
    assert.equal(h.host.jobs()[0].code, "HOST_WORKER_UNREACHABLE");
    h.host.continueHeld();
    await h.host.idle();
    assert.deepEqual(h.done, [[jobId, "JOB_FAILED"]]);
    assert.equal(h.reports.length, 1);
    assert.equal(h.issueReads.length, 1);
  });

  const kept: Array<[string, Error | { status: number; data: unknown }]> = [
    ["no response", new Error("socket hang up")],
    ["a rate limit", answered(403, "API rate limit exceeded",
      { "x-ratelimit-remaining": "0" })],
    ["a 5xx", answered(502, "Server Error")],
    ["a 403", answered(403, "Resource not accessible by integration")],
    ["a 404", answered(404, "Not Found")],
    ["a 410 for disabled Issues", answered(410, "Issues are disabled for this repo")],
    ["a transferred Issue", { status: 301, data: { message: "Moved Permanently" } }],
    ["an open Issue", { status: 200, data: { state: "open" } }],
    ["a closed Issue", { status: 200, data: { state: "closed" } }],
  ];
  for (const [name, answer] of kept) {
    it(`holds the job with the report's code after ${name}`, async () => {
      const h = await harness();
      h.world.exitCode = 1;
      h.reportFailures.push(new HostError("GITHUB_WRITE_UNCONFIRMED", "no report"));
      h.setIssueAnswer(answer);
      h.host.handle(agentJob);
      await h.host.idle();
      assert.deepEqual(h.done, []);
      assert.equal(h.host.jobs()[0].code, "GITHUB_WRITE_UNCONFIRMED");
      assert.equal(h.world.containers.size, 1);
      assert.equal(h.issueReads.length, 1);
      const log = await h.log(jobId);
      assert.equal(log.match(/no report/g)?.length, 1);
      assert.doesNotMatch(log, /The Issue is deleted/);
    });
  }

  it("checks nothing without a client", async () => {
    const h = await harness();
    h.world.exitCode = 1;
    h.setConnectFails(true);
    h.setIssueAnswer(deleted());
    h.host.handle(agentJob);
    await h.host.idle();
    assert.equal(h.host.jobs()[0].code, "GITHUB_UNAVAILABLE");
    assert.deepEqual(h.issueReads, []);
    assert.match(await h.log(jobId), /connect refused/);
  });

  it("checks no Issue for a commit job or after a report", async () => {
    const h = await harness();
    h.world.exitCode = 1;
    h.setIssueAnswer(deleted());
    h.host.handle(agentJob);
    h.host.handle(routeJob);
    await h.host.idle();
    assert.equal(h.done.length, 2);
    assert.equal(h.reports.length, 1);
    assert.deepEqual(h.issueReads, []);
  });
});

describe("Host: job tokens", () => {
  const refused = (code: string, status: number) =>
    new WorkerCallError(code, `Worker answered ${status} ${code}`, status);

  it("drops a job the Worker no longer runs here, writing nothing", async () => {
    const h = await harness();
    h.tokens.push(refused("JOB_NOT_YOURS", 403));
    h.host.handle(agentJob);
    await h.host.idle();
    assert.deepEqual(h.done, []);
    assert.deepEqual(h.host.jobs(), []);
    assert.deepEqual(h.reports, []);
  });

  it("stops the link when the key is refused, without an ack", async () => {
    const h = await harness();
    h.tokens.push(refused("HOST_KEY_INVALID", 401));
    h.host.handle(agentJob);
    await h.host.idle();
    assert.equal(h.keyRefused(), 1);
    assert.deepEqual(h.done, []);
    assert.deepEqual(h.host.jobs(), []);
  });

  it("acks a repository without the App with APP_NOT_INSTALLED", async () => {
    const h = await harness();
    h.tokens.push(refused("APP_NOT_INSTALLED", 409));
    h.host.handle(agentJob);
    await h.host.idle();
    assert.deepEqual(h.done, [[jobId, "APP_NOT_INSTALLED"]]);
    assert.match(await h.log(jobId), /Install the Nibfin App/);
  });

  it("acks a failure with its own code when the App is gone at report time",
    async () => {
      const h = await harness();
      h.world.exitCode = 1;
      h.tokens.push(token("ghs_old", now), refused("APP_NOT_INSTALLED", 409));
      h.host.handle(agentJob);
      await h.host.idle();
      assert.deepEqual(h.done, [[jobId, "JOB_FAILED"]]);
      assert.deepEqual(h.reports, []);
    });

  it("holds a job on a passing failure and continues it on a host event", async () => {
    const h = await harness();
    h.tokens.push(refused("GITHUB_UNAVAILABLE", 502), new Error("offline"));
    h.host.handle(agentJob);
    await h.host.idle();
    assert.deepEqual(h.host.jobs()[0].state, "held");
    assert.deepEqual(h.host.jobs()[0].code, "GITHUB_UNAVAILABLE");
    // A replay of a held job continues it.
    h.host.handle(agentJob);
    await h.host.idle();
    assert.deepEqual(h.host.jobs()[0].code, "HOST_WORKER_UNREACHABLE");
    h.host.continueHeld();
    await h.host.idle();
    assert.deepEqual(h.done, [[jobId, "success"]]);
    assert.equal(h.runs().length, 1);
  });

  it("continues held jobs when another job leaves the host", async () => {
    const h = await harness();
    h.tokens.push(refused("GITHUB_UNAVAILABLE", 502));
    h.host.handle(agentJob);
    await h.host.idle();
    h.host.handle(routeJob);
    await h.host.idle();
    assert.deepEqual(h.done.map(([id]) => id).sort(), [jobId, otherJobId].sort());
  });
});

describe("Host: ack and recovery", () => {
  it("holds a job whose done fails and acks it on its replay", async () => {
    const h = await harness();
    h.doneFailures.push(new HostError("HOST_WORKER_UNREACHABLE", "x"), new Error("y"));
    h.host.handle(agentJob);
    await h.host.idle();
    assert.equal(h.host.jobs()[0].code, "HOST_WORKER_UNREACHABLE");
    h.host.handle(agentJob);
    await h.host.idle();
    assert.equal(h.host.jobs()[0].code, "HOST_WORKER_UNREACHABLE");
    h.host.handle(agentJob);
    await h.host.idle();
    assert.deepEqual(h.done, [[jobId, "success"]]);
    assert.equal(h.runs().length, 1);
    assert.equal(h.tokenCalls.length, 1);
  });

  it("re-attaches to a running container and serves its socket again", async () => {
    const h = await harness();
    h.world.containers.set(`nibfin-job-${jobId}`, { running: true, exitCode: 0 });
    h.host.handle(agentJob);
    await h.host.idle();
    assert.equal(h.runs().length, 0);
    assert.deepEqual(h.tokenCalls, []);
    assert.equal(h.sockets.length, 1);
    assert.equal(h.sockets[0].closed, true);
    assert.deepEqual(h.done, [[jobId, "success"]]);
    assert.match(await h.log(jobId), /Re-attached to the running container/);
  });

  it("holds a job whose container Podman can no longer follow", async () => {
    const h = await harness();
    h.world.containers.set(`nibfin-job-${jobId}`, { running: true, exitCode: 0 });
    h.world.waitFails = true;
    h.host.handle(agentJob);
    await h.host.idle();
    assert.equal(h.host.jobs()[0].code, "HOST_PODMAN_FAILED");
    assert.equal(h.sockets[0].closed, true);
    h.world.waitFails = false;
    h.world.waitRejects = true;
    h.host.continueHeld();
    await h.host.idle();
    assert.equal(h.host.jobs()[0].code, "HOST_PODMAN_FAILED");
    assert.match(await h.log(jobId), /podman wait: connection lost/);
  });

  it("reports a job whose socket cannot be opened before the start", async () => {
    const h = await harness();
    h.setSocketFails(true);
    h.world.reportWrote = false;
    h.world.staleImage = true;
    h.host.handle(agentJob);
    await h.host.idle();
    assert.deepEqual(h.done, [[jobId, "HOST_JOB_FAILED"]]);
    assert.equal(h.runs().length, 0);
    const log = await h.log(jobId);
    assert.match(log, /Kept image eee5: podman refused to remove it/);
    assert.match(log, /report step/);
    assert.match(log, /Nibfin's stop stands as it is/);
  });

  it("holds a job whose socket cannot be served on re-attach", async () => {
    const h = await harness();
    h.world.containers.set(`nibfin-job-${jobId}`, { running: true, exitCode: 0 });
    h.setSocketFails(true);
    h.host.handle(agentJob);
    await h.host.idle();
    assert.equal(h.host.jobs()[0].code, "HOST_JOB_FAILED");
  });

  it("reports an exited container without starting it again", async () => {
    const h = await harness();
    h.world.containers.set(`nibfin-job-${jobId}`, { running: false, exitCode: 2 });
    h.world.removeFails = true;
    // A log that cannot be read: pruning the old logs fails and is let go.
    await mkdir(join(h.dir, "logs"), { recursive: true });
    await symlink("/nibfin-missing", join(h.dir, "logs", "broken.log"));
    h.host.handle({ ...agentJob, id: otherJobId });
    h.host.handle(agentJob);
    await h.host.idle();
    assert.equal(h.runs().length, 1);
    assert.deepEqual(h.done.find(([id]) => id === jobId), [jobId, "JOB_FAILED"]);
    const log = await h.log(jobId);
    assert.match(log, /Found the exited container .* \(exit code 2\)/);
    assert.match(log, /Kept the container: HOST_PODMAN_FAILED/);
  });

  it("holds a job whose log cannot be opened", async () => {
    const h = await harness();
    await writeFile(join(h.dir, "logs"), "not a directory");
    h.host.handle(agentJob);
    await h.host.idle();
    assert.equal(h.host.jobs()[0].code, "EEXIST");
    assert.match(h.lines.join("\n"), new RegExp(`job ${jobId}: EEXIST: .*\\n` +
      `job ${jobId}: Held with EEXIST`));
    assert.deepEqual(h.runs(), []);
  });

  it("logs a job directory it cannot remove", async () => {
    const h = await harness();
    h.world.containers.set(`nibfin-job-${jobId}`, { running: false, exitCode: 0 });
    await writeFile(join(h.dir, "jobs"), "not a directory");
    h.host.handle(agentJob);
    await h.host.idle();
    assert.deepEqual(h.done, [[jobId, "success"]]);
    assert.match(await h.log(jobId), /Kept the job directory: .*ENOTDIR/);
  });

  it("finishes this host's exited containers on start", async () => {
    const h = await harness();
    h.world.containers.set(`nibfin-job-${jobId}`, { running: false, exitCode: 0 });
    h.world.exited = [{ Labels: {
      "io.github.taco3064.nibfin.job": jobId,
      "io.github.taco3064.nibfin.repo": "octo/app",
      "io.github.taco3064.nibfin.issue": "7",
      "io.github.taco3064.nibfin.stage": "deliver",
      "io.github.taco3064.nibfin.provider": "claude",
    } }];
    await h.host.sweep();
    await h.host.idle();
    assert.deepEqual(h.done, [[jobId, "success"]]);
  });
});

describe("Host: invalid jobs and status", () => {
  it("acks an invalid job with an id and logs one without", async () => {
    const h = await harness();
    await h.host.rejectInvalid(new InvalidJob(jobId, "stage is not a Nibfin stage"));
    await h.host.rejectInvalid(new InvalidJob(undefined, "the job id is not a UUID"));
    h.doneFailures.push(new HostError("HOST_WORKER_UNREACHABLE", "down"));
    await h.host.rejectInvalid(new InvalidJob(otherJobId, "bad"));
    assert.deepEqual(h.done, [[jobId, "JOB_INVALID"]]);
    assert.deepEqual(h.lines, [
      "JOB_INVALID: stage is not a Nibfin stage",
      "JOB_INVALID: the job id is not a UUID",
      "JOB_INVALID: bad",
      `job ${otherJobId}: HOST_WORKER_UNREACHABLE: down`,
    ]);
  });

  it("lists running and held jobs for the status feed", async () => {
    const h = await harness();
    h.tokens.push(new HostError("GITHUB_UNAVAILABLE", "x"));
    h.host.handle(agentJob);
    h.host.handle(routeJob);
    assert.deepEqual(h.host.jobs(), [
      { id: jobId, repo: "octo/app", issue: 7, stage: "deliver", provider: "claude",
        state: "running", startedAt: "2026-11-30T12:00:00.000Z",
        log: join(h.dir, "logs", `${jobId}.log`) },
      { id: otherJobId, repo: "octo/app", sha, stage: "route", state: "running",
        startedAt: "2026-11-30T12:00:00.000Z",
        log: join(h.dir, "logs", `${otherJobId}.log`) },
    ]);
    await h.host.idle();
    // The route left the host, so the held job continued and finished too.
    assert.equal(h.done.length, 2);
  });
});

interface StageErrorLike {
  code: string;
  message: string;
}
