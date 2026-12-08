// `nibfin host …`: nibfin-host's service and the two reads gh-nibfin and the
// Dashboard use through `podman exec` (src/host/README.md).
import { watch } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { type RunPodman, realPodman } from "./pull-image.ts";
import { type ActingClient, connectAs } from "../github/client.ts";
import { writeVerifyStatus } from "../github/verification.ts";
import { type LogLine, realWait, type Wait } from "../github/retry.ts";
import { type GitRunner, runGitProcess } from "../stages/git.ts";
import { describeFailure, reportJobFailed } from "../stages/pending.ts";
import { HostError } from "./errors.ts";
import { isJobId } from "./job.ts";
import { logPath } from "./job-log.ts";
import { type JobSocket, type JobSocketDeps, openJobSocket } from "./job-socket.ts";
import { type After, type Dial, dialWebSocket, type LinkState, realAfter, WorkerLink }
  from "./link.ts";
import { Podman } from "./podman.ts";
import { Host } from "./runner.ts";
import { hostDir, readHostKey, readSettings } from "./settings.ts";
import { buildStatus, statusPath, writeStatus } from "./status.ts";
import { WorkerApi } from "./worker-api.ts";

export interface HostIo {
  stdout: { write(text: string): unknown };
  stderr: { write(text: string): unknown };
}

/** What `nibfin host` uses; tests replace them. */
export interface HostCliDeps {
  env: NodeJS.ProcessEnv;
  fetch: typeof fetch;
  dial: Dial;
  after: After;
  podman: RunPodman;
  git: GitRunner;
  /** As `HostDeps.connect`. */
  connect: (
    token: string,
    login: string,
    log: LogLine,
    signal: AbortSignal,
  ) => Promise<ActingClient>;
  report: typeof reportJobFailed;
  /** As `HostDeps.writeStatus`. */
  writeStatus: typeof writeVerifyStatus;
  openSocket: (path: string, deps: JobSocketDeps) => Promise<JobSocket>;
  wait: Wait;
  now: () => number;
  /** Calls `stop` once on SIGTERM or SIGINT. */
  onSignal: (stop: () => void) => void;
  /** Ends the process after the service stopped, while job children may still run. */
  exit: (code: number) => void;
  /** Ends `host status --follow`; it never fires outside tests. */
  signal?: AbortSignal;
}

export const defaultHostCliDeps: HostCliDeps = {
  env: process.env,
  fetch: (input, init) => fetch(input, init),
  dial: dialWebSocket,
  after: realAfter,
  podman: realPodman,
  git: runGitProcess,
  connect: (token, login, log, signal) =>
    connectAs(token, login, { request: { signal } }, log),
  report: reportJobFailed,
  writeStatus: writeVerifyStatus,
  openSocket: openJobSocket,
  wait: realWait,
  now: () => Date.now(),
  onSignal: (stop) => {
    process.once("SIGTERM", stop);
    process.once("SIGINT", stop);
  },
  exit: (code) => process.exit(code),
};

export const hostUsage = `Usage: nibfin host run
       nibfin host status [--follow]
       nibfin host log <job id>

run     The nibfin-host service (the quadlet's command); reads NIBFIN_HOST_DIR
status  Prints status.json; --follow prints it again on every change
log     Prints one job's log
`;

/**
 * The service: connects to the Worker, runs the jobs it sends and keeps
 * `status.json` current. It finishes every exited job container first. On SIGTERM it
 * closes the link and returns; job containers keep running and the next start
 * re-attaches to them.
 */
export async function runHostService(io: HostIo, deps: HostCliDeps): Promise<number> {
  const dir = hostDir(deps.env);
  const settings = await readSettings(dir);
  const key = await readHostKey(dir);
  await mkdir(join(dir, "jobs"), { recursive: true });
  await mkdir(join(dir, "logs"), { recursive: true });
  const log: LogLine = (line) => void io.stdout.write(`${line}\n`);
  const worker = new WorkerApi({
    origin: settings.worker,
    key,
    fetch: deps.fetch,
    wait: deps.wait,
    log,
  });
  let state: LinkState = "connecting";
  let since = deps.now();
  const write = () => {
    const status = buildStatus(
      settings,
      { state, since: new Date(since).toISOString() },
      host.jobs(),
      deps.now(),
    );
    writeStatus(statusPath(dir), status);
  };
  const host: Host = new Host({
    settings,
    worker,
    podman: new Podman(deps.podman, deps.env),
    git: deps.git,
    connect: deps.connect,
    report: deps.report,
    writeStatus: deps.writeStatus,
    openSocket: deps.openSocket,
    wait: deps.wait,
    now: deps.now,
    log,
    onKeyRefused: () => link.refuse(),
    onChange: write,
  });
  const link: WorkerLink = new WorkerLink({
    origin: settings.worker,
    key,
    providers: settings.providers,
    verificationSlots: settings.verificationSlots,
    dial: deps.dial,
    after: deps.after,
    log,
    onState: (next) => {
      state = next;
      since = deps.now();
      write();
    },
    onJob: (job) => host.handle(job),
    onInvalidJob: (error) => void host.rejectInvalid(error),
    onStop: (id) => void host.stop(id),
    onHostEvent: () => host.continueHeld(),
  });
  write();
  log(`nibfin-host ${settings.name} for user ${settings.user} starting`);
  try {
    await host.sweep();
  } catch (error) {
    log(`Could not list exited job containers: ${describeFailure(error)}`);
  }
  link.start();
  await new Promise<void>((resolve) => deps.onSignal(resolve));
  link.stop();
  log("Stopped; running job containers keep running");
  return 0;
}

async function printStatus(io: HostIo, path: string): Promise<void> {
  try {
    io.stdout.write(await readFile(path, "utf8"));
  } catch {
    // Between a write and its rename, or before the first write: the next change
    // prints it.
  }
}

/** `status [--follow]`: `status.json`, and with `--follow` each new version. */
async function status(args: readonly string[], io: HostIo, deps: HostCliDeps) {
  const dir = hostDir(deps.env);
  const path = statusPath(dir);
  if (args[0] !== "--follow") {
    io.stdout.write(await readFile(path, "utf8"));
    return 0;
  }
  await new Promise<void>((resolve, reject) => {
    // Every rewrite renames a new status.json into the directory.
    const watcher = watch(dir, { signal: deps.signal }, (_event, filename) => {
      if (filename === "status.json") {
        void printStatus(io, path);
      }
    });
    watcher.on("close", resolve);
    watcher.on("error", reject);
    void printStatus(io, path);
  });
  return 0;
}

/** `log <id>`: the job's log. */
async function jobLog(args: readonly string[], io: HostIo, deps: HostCliDeps) {
  const id = args[0];
  if (!isJobId(id)) {
    throw new HostError("JOB_INVALID", "The job id must be a UUID");
  }
  const path = logPath(hostDir(deps.env), id);
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    throw new HostError(
      "HOST_LOG_MISSING",
      `No log for job ${id} on this host (logs are kept 7 days)`,
      error,
    );
  }
  io.stdout.write(text);
  return 0;
}

/** Runs `nibfin host <args>` and returns the exit code. */
export async function runHost(
  args: readonly string[],
  io: HostIo,
  deps: HostCliDeps = defaultHostCliDeps,
): Promise<number> {
  const [command, ...rest] = args;
  try {
    if (command === "run" && rest.length === 0) {
      const code = await runHostService(io, deps);
      deps.exit(code);
      return code;
    }
    if (command === "status" && (rest.length === 0 ||
      (rest.length === 1 && rest[0] === "--follow"))) {
      return await status(rest, io, deps);
    }
    if (command === "log" && rest.length === 1) {
      return await jobLog(rest, io, deps);
    }
  } catch (error) {
    io.stderr.write(`nibfin: ${describeFailure(error)}\n`);
    return 1;
  }
  if (args.length === 1 && command === "--help") {
    io.stdout.write(hostUsage);
    return 0;
  }
  io.stderr.write(hostUsage);
  return 1;
}
