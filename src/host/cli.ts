// `nibfin host …`: nibfin-host's service and the two reads gh-nibfin and the
// Dashboard use through `podman exec` (src/host/README.md).
import { watch } from "node:fs";
import { mkdir, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { type RunPodman, realPodman } from "./pull-image.ts";
import { type ActingClient, connectAs } from "../github/client.ts";
import { writeVerifyStatus } from "../github/verification.ts";
import { declaredRunner } from "./command-starts.ts";
import { AgentAccess, loginShared } from "./agent-access.ts";
import { HostCommands, readRunner } from "./commands.ts";
import { type LogLine, realWait, type Wait } from "../github/retry.ts";
import { type GitRunner, runGitProcess } from "../stages/git.ts";
import { describeFailure, reportJobFailed } from "../stages/pending.ts";
import { HostError } from "./errors.ts";
import { isJobId } from "./job.ts";
import { logPath } from "./job-log.ts";
import { type JobSocket, type JobSocketDeps, openJobSocket } from "./job-socket.ts";
import { type After, type Declared, type Dial, dialWebSocket, realAfter, WorkerLink }
  from "./link.ts";
import { Podman } from "./podman.ts";
import { ProjectImages } from "./project-image.ts";
import { Host } from "./runner.ts";
import {
  connectionDir,
  type ConnectionSettings,
  hostDir,
  type HostSettings,
  isHosting,
  readHostKey,
  readSettings,
} from "./settings.ts";
import { agentKind, SlotPool, verificationKind } from "./slots.ts";
import { buildStatus, type LinkStatus, statusPath, writeStatus } from "./status.ts";
import { readUsage } from "./usage.ts";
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
       nibfin host status [--follow | --usage]
       nibfin host log <job id>

run     The nibfin-host service (the quadlet's command); reads NIBFIN_HOST_DIR
status  Prints status.json; --follow prints it again on every change; --usage
        prints when each connection's jobs ran
log     Prints one job's log
`;

/** The places of the host, shared by every connection, and the connections' limits. */
function slotPool(settings: HostSettings): SlotPool {
  const totals = new Map([
    [agentKind, settings.slots],
    [verificationKind, settings.verificationSlots],
  ]);
  const limits = new Map(settings.connections.flatMap(({ id, slotLimit }) =>
    slotLimit === undefined ? [] : [[id ?? "", slotLimit] as const]));
  return new SlotPool(totals, limits);
}

/**
 * What `connection`'s Worker is told now: agent places and providers only while
 * `access` allows agent jobs, and `verifyOnly` while it takes verification stages only.
 * Every connection is told the station's whole job limit and whether the station serves
 * more than one installation; several Workers for one installation do not make it so.
 */
function declaredTo(
  settings: HostSettings,
  pool: SlotPool,
  { id }: ConnectionSettings,
  access: AgentAccess,
): Declared {
  const owner = id ?? "";
  const { agents, verifyOnly } = access;
  const installations = new Set(settings.connections.map((one) => one.installation));
  return {
    jobs: agents ? pool.declared(owner, agentKind) : 0,
    providers: agents ? settings.providers.map(({ name }) => name) : [],
    verificationSlots: pool.declared(owner, verificationKind),
    waitingJobs: pool.waiting(owner),
    whole: { jobs: settings.slots, shared: installations.size > 1 },
    ...(verifyOnly ? { verifyOnly: true as const } : {}),
  };
}

/** One connection the service runs. */
interface Served {
  connection: ConnectionSettings;
  access: AgentAccess;
  host: Host;
  link: WorkerLink;
  status: LinkStatus;
}

/** Writes `status.json` for all of `served`. */
function writeHostStatus(
  settings: HostSettings,
  served: readonly Served[],
  now: number,
): void {
  const named = served.flatMap(({ connection: { id, slotLimit }, access, status }) =>
    id === undefined
      ? []
      : [{
          id,
          ...(slotLimit === undefined ? {} : { slotLimit }),
          worker: status,
          ...(access.code === undefined ? {} : { code: access.code }),
        }]);
  const status = buildStatus(
    settings,
    served.find(({ connection }) => connection.id === undefined)?.status,
    served.flatMap(({ host }) => host.jobs()),
    now,
    named,
  );
  writeStatus(statusPath(settings.dir), status);
}

/**
 * The service: connects to each connection's Worker, runs the jobs they send in the
 * host's shared places, hands the owner's commands to the host's runner and keeps
 * `status.json` current. It finishes every exited job container and re-attaches every
 * running one before the first `status.json`, so no status shows a running job as gone.
 * On SIGTERM it closes the links and returns; job containers keep
 * running and the next start re-attaches to them.
 */
export async function runHostService(io: HostIo, deps: HostCliDeps): Promise<number> {
  const dir = hostDir(deps.env);
  const settings = await readSettings(dir);
  // Every key is read before anything is written or dialled.
  const keyed = [];
  for (const connection of settings.connections) {
    keyed.push({ connection, key: await readHostKey(dir, connection.id) });
  }
  const log: LogLine = (line) => void io.stdout.write(`${line}\n`);
  const pool = slotPool(settings);
  const podman = new Podman(deps.podman, deps.env);
  const images = new ProjectImages({ podman, now: deps.now, after: deps.after });
  const served: Served[] = [];
  // Held until the start-up listing is done: an earlier status would omit the running
  // job containers that are about to be re-attached.
  let listed = false;
  const write = () => {
    if (listed) {
      writeHostStatus(settings, served, deps.now());
    }
  };
  // Read once, like the settings (R6.26).
  const runner = declaredRunner(settings, await readRunner(dir, log));
  const commands = new HostCommands(dir, log);
  for (const { connection, key } of keyed) {
    const { id, installation } = connection;
    // Every endpoint of the installation is under this prefix on the Worker's origin.
    const base = `${connection.worker}/installations/${installation}`;
    await mkdir(join(connectionDir(dir, id), "jobs"), { recursive: true });
    await mkdir(join(connectionDir(dir, id), "logs"), { recursive: true });
    const say: LogLine = id === undefined ? log : (line) => log(`[${id}] ${line}`);
    const worker = new WorkerApi({
      base,
      key,
      fetch: deps.fetch,
      wait: deps.wait,
      log: say,
    });
    const owner = id ?? null;
    const slotOwner = id ?? "";
    commands.add(owner, worker);
    // A hosting connection's installation is a customer's: it never commands the host.
    const takes = runner === undefined || isHosting(settings, id)
      ? undefined
      : {
          runner,
          receive: (message: Record<string, unknown>) =>
            void commands.receive(owner, message),
        };
    const status: LinkStatus = {
      state: "connecting",
      since: new Date(deps.now()).toISOString(),
    };
    const access = new AgentAccess(settings, id);
    const declared = () => declaredTo(settings, pool, connection, access);
    const host: Host = new Host({
      settings,
      connection: id,
      access,
      pool,
      worker,
      podman,
      images,
      git: deps.git,
      connect: deps.connect,
      report: deps.report,
      writeStatus: deps.writeStatus,
      openSocket: deps.openSocket,
      wait: deps.wait,
      now: deps.now,
      log: say,
      onKeyRefused: () => link.refuse(),
      onChange: write,
    });
    const link: WorkerLink = new WorkerLink({
      base,
      key,
      ...declared(),
      ...(takes === undefined ? {} : { commands: takes }),
      dial: deps.dial,
      after: deps.after,
      log: say,
      onState: (state) => {
        status.state = state;
        status.since = new Date(deps.now()).toISOString();
        // What the Worker answered, and what waited, is not known on a lost link; its
        // Worker says both again.
        if (state !== "connected") {
          access.forget();
          link.redeclare(declared());
          pool.setWaiting(slotOwner, []);
        }
        write();
        if (state === "connected") {
          void commands.deliver();
        }
      },
      onJob: (job) => host.handle(job),
      onInvalidJob: (error) => void host.rejectInvalid(error),
      onStop: (jobId) => void host.stop(jobId),
      onHostEvent: () => host.continueHeld(),
      onStation: (agentJobs) => {
        if (access.answer(agentJobs)) {
          say(`${loginShared}: the station's login would be shared between customers, ` +
            "so this connection's agent jobs wait; this customer needs a system user " +
            "and a station of its own");
        }
        link.redeclare(declared());
        write();
      },
      onWaiting: ({ agent, verification }) => pool.setWaiting(slotOwner, [
        // A connection that may run no agent job gets no turn for one.
        ...(agent && access.agents ? [agentKind] : []),
        ...(verification ? [verificationKind] : []),
      ]),
    });
    served.push({ connection, access, host, link, status });
  }
  pool.onChange = () => {
    for (const { connection, access, link } of served) {
      link.redeclare(declaredTo(settings, pool, connection, access));
    }
  };
  log(`nibfin-host ${settings.name} for user ${settings.user} starting`);
  if (settings.skippedCodex) {
    log(
      "settings.json: skipped the codex provider, which Nibfin no longer supports" +
        (settings.providers.length === 0
          ? "; this station has no provider and runs no jobs — run " +
            "gh nibfin station add claude"
          : ""),
    );
  }
  for (const { host } of served) {
    try {
      await host.sweep();
    } catch (error) {
      log(`Could not list running and exited job containers: ${describeFailure(error)}`);
    }
  }
  listed = true;
  write();
  // Opened last, so that a failed start leaves nothing that keeps the process alive.
  const watcher = await commands.watch();
  void commands.deliver();
  for (const { link } of served) {
    // What the swept jobs hold is declared from the first `hello`.
    link.start();
  }
  await new Promise<void>((resolve) => deps.onSignal(resolve));
  watcher?.close();
  for (const { link } of served) {
    link.stop();
  }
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

/**
 * `status`: `status.json`, with `--follow` also each new version of it, and with
 * `--usage` the usage records instead.
 */
async function status(args: readonly string[], io: HostIo, deps: HostCliDeps) {
  const dir = hostDir(deps.env);
  const path = statusPath(dir);
  if (args[0] === "--usage") {
    io.stdout.write(`${JSON.stringify(await readUsage(dir), null, 2)}\n`);
    return 0;
  }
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

/** The job's log, from the default connection's logs or a named connection's. */
async function readLog(dir: string, id: string): Promise<string> {
  try {
    return await readFile(logPath(dir, id), "utf8");
  } catch (error) {
    const named = await readdir(join(dir, "connections")).catch(() => []);
    for (const connection of named) {
      const path = logPath(connectionDir(dir, connection), id);
      const text = await readFile(path, "utf8").catch(() => undefined);
      if (text !== undefined) {
        return text;
      }
    }
    throw new HostError(
      "HOST_LOG_MISSING",
      `No log for job ${id} on this host (logs are kept 7 days)`,
      error,
    );
  }
}

/** `log <id>`: the job's log. */
async function jobLog(args: readonly string[], io: HostIo, deps: HostCliDeps) {
  const id = args[0];
  if (!isJobId(id)) {
    throw new HostError("JOB_INVALID", "The job id must be a UUID");
  }
  io.stdout.write(await readLog(hostDir(deps.env), id));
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
      (rest.length === 1 && ["--follow", "--usage"].includes(rest[0])))) {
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
