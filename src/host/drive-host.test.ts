// Test support that runs a nibfin-host `Host` over one fake world of Podman, the
// Worker and GitHub. It holds no tests of its own.
import { createHash } from "node:crypto";
import { access, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { makeTempDir } from "../agent/fake-cli.test.ts";
import type { ActingClient } from "../github/client.ts";
import type { GitCall } from "../stages/git.ts";
import { AgentAccess } from "./agent-access.ts";
import { HostError } from "./errors.ts";
import {
  fakePodman,
  jobId,
  manualTimers,
  otherJobId,
  type PodmanReply,
  settingsJson,
} from "./fixtures.test.ts";
import type { HostJob } from "./job.ts";
import type { JobSocketDeps } from "./job-socket.ts";
import { Podman } from "./podman.ts";
import { ProjectImages } from "./project-image.ts";
import { Host } from "./runner.ts";
import { parseSettings } from "./settings.ts";
import { agentKind, SlotPool, verificationKind } from "./slots.ts";
import type { JobProposal, JobToken } from "./worker-api.ts";

export const sha = "c".repeat(40);
export const now = Date.parse("2026-11-30T12:00:00Z");
export const token = (value = "ghs_one", expiresAt = now + 3600_000): JobToken => ({
  token: value,
  expiresAt,
  bot: { login: "nibfin-octo[bot]", id: 99 },
});

export const agentJob: HostJob = {
  id: jobId, repo: "octo/app", issue: 7, stage: "deliver", reason: "review",
  provider: "claude", writers: ["octo"], unconditional: false,
};
export const routeJob: HostJob = {
  id: otherJobId, repo: "octo/app", sha, stage: "route", writers: [],
  unconditional: true,
};

/** A start error that names a file of the user namespace's setup and the token. */
export const namespaceError =
  "Error: crun: write to `/proc/sys/net/ipv4/ping_group_range`: ghs_one\n";

type TokenReply = JobToken | Error;

/** The Podman service, the Worker and GitHub as one fake world. */
export async function harness(options: {
  settings?: object;
  /** The named connection the host serves. */
  connection?: string;
  /** The slots, when another harness's host shares them. */
  pool?: SlotPool;
  /** Where the host keeps its files, when another harness's host shares it. */
  dir?: string;
  /** The project images, when another harness's host shares them. */
  images?: ProjectImages;
} = {}) {
  const dir = options.dir ?? await makeTempDir("host-runner-");
  const json = JSON.stringify({ ...settingsJson, ...options.settings });
  const settings = parseSettings(dir, json);
  // The image cleanup before an agent job reads the file again.
  await writeFile(join(dir, "settings.json"), json);
  const world = {
    containers: new Map<string, {
      running: boolean;
      exitCode: number;
      oomKilled?: boolean;
      /** Podman's status, such as `created` for one a failed start left. */
      status?: string;
    }>(),
    /** Starts that fail while the user namespace is set up, leaving a container. */
    namespaceFailures: 0,
    pullFailures: 0,
    startFails: false,
    exitCode: 0,
    // What Podman says of an exited container's OOM kill; undefined answers no value.
    oomKilled: undefined as boolean | undefined,
    stateFails: false,
    waitFails: false,
    waitRejects: false,
    staleImage: false,
    reportWrote: true,
    removeFails: false,
    removeRejects: false,
    exited: [] as unknown[],
    /** What `podman container inspect` says of a container, for its usage record. */
    inspected: {} as object,
    /** The checkout's `.nibfin/Containerfile`, and its mode. */
    containerfile: undefined as string | undefined,
    containerfileMode: "100644",
    /** A Podman command that never returns until it is aborted. */
    hangs: undefined as string | undefined,
    onHang: () => {},
    /** Answers a Podman call in place of the world when it gives a reply. */
    override: (() => undefined) as (
      args: readonly string[],
    ) => PodmanReply | undefined,
  };
  // Calls a test keeps unfinished: the next call of that name waits for its release.
  const gates = new Map<string, { enter: () => void; released: Promise<void> }>();
  const gate = (name: string) => {
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((resolve) => (enter = resolve));
    const released = new Promise<void>((resolve) => (release = resolve));
    gates.set(name, { enter, released });
    return { entered, release };
  };
  const pass = async (name: string) => {
    const kept = gates.get(name);
    if (kept !== undefined) {
      gates.delete(name);
      kept.enter();
      await kept.released;
    }
  };
  const answer = (args: readonly string[]): PodmanReply => {
    const name = args.at(-1)!;
    const replaced = world.override(args);
    if (replaced !== undefined) {
      return replaced;
    }
    switch (args[0]) {
      case "container":
        if (world.stateFails) {
          return { exitCode: 125, stderr: "cannot connect to Podman\n" };
        }
        if (args[1] === "exists") {
          return { exitCode: world.containers.has(name) ? 0 : 1 };
        }
        if (!args.includes("--format")) {
          return world.containers.has(name)
            ? { exitCode: 0, stdout: JSON.stringify([world.inspected]) }
            : { exitCode: 125, stderr: "no such container\n" };
        }
        {
          const c = world.containers.get(name)!;
          return {
            exitCode: 0,
            stdout: `${c.running} ${c.exitCode} ${c.oomKilled ?? "<no value>"} ` +
              `${c.status ?? "exited"}\n`,
          };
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
        if (args.includes("json")) {
          return { exitCode: 0, stdout: "[]" };
        }
        return {
          exitCode: 0,
          stdout: world.staleImage ? "eee5 ghcr.io/taco3064/nibfin" : "",
        };
      case "run": {
        if (world.startFails) {
          return { exitCode: 125, stderr: "Error: crun: cgroup ghs_one\n" };
        }
        const container = args[args.indexOf("--name") + 1];
        if (world.containers.has(container)) {
          return { exitCode: 125, stderr: "Error: the name is already in use\n" };
        }
        if (world.namespaceFailures > 0) {
          world.namespaceFailures -= 1;
          world.containers.set(container,
            { running: false, exitCode: 0, status: "created" });
          return { exitCode: 126, stderr: namespaceError };
        }
        world.containers.set(container, {
          running: false, exitCode: world.exitCode, oomKilled: world.oomKilled,
        });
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
        // Without `--force` Podman refuses to remove a running container.
        if (!args.includes("--force") && world.containers.get(name)?.running) {
          return { exitCode: 2, stderr: "container is running\n" };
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
    run: async (request: Parameters<typeof fake.run>[0]) => {
      await pass(`podman ${request.args[0]}`);
      if (world.waitRejects && request.args[0] === "wait") {
        throw new Error("podman wait: connection lost");
      }
      if (world.removeRejects && request.args[0] === "rm") {
        throw new Error("podman cannot be started");
      }
      const status = await fake.run(request);
      if (request.args[0] === world.hangs) {
        world.onHang();
        await new Promise((resolve) =>
          request.signal!.addEventListener("abort", resolve));
        return { exitCode: null, signal: null };
      }
      return status;
    },
  };
  const tokens: TokenReply[] = [];
  const done: Array<[string, string]> = [];
  const doneFailures: Error[] = [];
  const tokenCalls: string[] = [];
  const proposals: Array<JobProposal | Error> = [];
  const proposalCalls: string[] = [];
  const gitCalls: GitCall[] = [];
  let gitFails = false;
  const reports: unknown[][] = [];
  const reportFailures: Error[] = [];
  const signals: AbortSignal[] = [];
  const statuses: unknown[][] = [];
  const statusFailures: Error[] = [];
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
  const pool = options.pool ?? new SlotPool(
    new Map<string, number>([
      [agentKind, settings.slots],
      [verificationKind, settings.verificationSlots],
    ]),
    new Map(),
  );
  const client =
    new Podman(podman.run, { PATH: "/bin", CONTAINER_HOST: "unix:///p.sock" });
  const timers = manualTimers();
  let clock = now;
  const images = options.images ??
    new ProjectImages({ podman: client, now: () => clock, after: timers.after });
  const access = new AgentAccess(settings, options.connection);
  const host = new Host({
    settings,
    connection: options.connection,
    access,
    pool,
    worker: {
      token: async (id) => {
        tokenCalls.push(id);
        await pass("token");
        const next = tokens.shift() ?? token();
        if (next instanceof Error) {
          throw next;
        }
        return next;
      },
      proposal: async (id) => {
        proposalCalls.push(id);
        await pass("proposal");
        const next = proposals.shift();
        if (next instanceof Error) {
          throw next;
        }
        return next;
      },
      done: async (id, result) => {
        await pass("done");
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
    podman: client,
    images,
    git: async (call) => {
      gitCalls.push(call);
      await pass("git");
      const text = world.containerfile;
      let stdout = "";
      if (text !== undefined && call.args.includes("ls-tree")) {
        const mode = world.containerfileMode;
        stdout = `${mode} blob ${blobOf(text)}\t.nibfin/Containerfile\n`;
      } else if (text !== undefined && call.args.includes("cat-file")) {
        stdout = call.args.includes("-s") ? `${Buffer.byteLength(text)}\n` : text;
      }
      return gitFails
        ? { exitCode: 128, stdout: "", stderr: "fatal: auth ghs_one failed\n" }
        : { exitCode: 0, stdout, stderr: "" };
    },
    connect: async (value, login, log, signal) => {
      log("connected");
      signals.push(signal);
      await pass("connect");
      if (connectFails) {
        throw new Error("connect refused");
      }
      const request = (route: string, parameters: unknown) => {
        issueReads.push([route, parameters]);
        return issueAnswer instanceof Error
          ? Promise.reject(issueAnswer)
          : Promise.resolve(issueAnswer);
      };
      return { token: value, actor: { login, id: 99 }, request } as unknown as
        ActingClient;
    },
    report: async (...args) => {
      reports.push(args);
      args[5]("report step");
      await pass("report");
      const failure = reportFailures.shift();
      if (failure !== undefined) {
        throw failure;
      }
      return world.reportWrote;
    },
    writeStatus: async (_client, repo, commit, status) => {
      await pass("status");
      const failure = statusFailures.shift();
      if (failure !== undefined) {
        throw failure;
      }
      statuses.push([repo, commit, status.state, status.description]);
      return {
        id: 1,
        state: status.state,
        description: status.description,
        targetUrl: undefined,
        createdAt: "",
      };
    },
    openSocket: async (path, deps) => {
      await pass("socket");
      if (socketFails) {
        throw new Error("EADDRINUSE");
      }
      const socket = { path, deps, closed: false };
      sockets.push(socket);
      return {
        close: () => {
          socket.closed = true;
          return Promise.resolve();
        },
      };
    },
    wait: () => pass("wait"),
    now: () => clock,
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
    dir, settings, world, host, access, podman, runs, tokens, tokenCalls, proposals,
    proposalCalls, done, doneFailures,
    gitCalls, reports, reportFailures, sockets, workerCalls, lines, log, gate, signals,
    setGitFails: (value: boolean) => (gitFails = value),
    setSocketFails: (value: boolean) => (socketFails = value),
    issueReads,
    statuses,
    statusFailures,
    setIssueAnswer: (value: typeof issueAnswer) => (issueAnswer = value),
    setConnectFails: (value: boolean) => (connectFails = value),
    keyRefused: () => keyRefused,
    images,
    timers,
    setNow: (value: number) => (clock = value),
    changes: () => changes,
  };
}

/** A made-up blob sha that differs with the file's text. */
export const blobOf = (text: string) =>
  createHash("sha1").update(text).digest("hex");

export const allArgs = (h: Awaited<ReturnType<typeof harness>>) =>
  h.podman.calls.flatMap((c) => c.args).join(" ");

export async function exists(path: string): Promise<boolean> {
  return access(path).then(() => true, () => false);
}

/** The error Octokit throws for GitHub's answer `status` with `message`. */
export function answered(status: number, message: string, headers = {}): Error {
  return Object.assign(new Error(message), {
    status,
    response: { status, headers, data: { message } },
  });
}

export const deleted = () => answered(410, "This issue was deleted");
export const unread = () =>
  new HostError("GITHUB_READ_FAILED", "read octo/app#7: read failed (GraphQL)");
