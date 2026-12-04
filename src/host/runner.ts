// How nibfin-host runs the jobs the Worker pushes: each one in its own rootless Podman
// container from the Nibfin image, as `nibfin-job.yml` runs a Job (check out, pull,
// `podman run`, clean up), then a failure report on the Issue and the job's `done`.
// Light jobs (`route`, `finish`) and agent jobs start at once: the Worker sends an
// agent job only when a slot of its provider is free (R5.70, R5.79).
//
// A job leaves the host only after `done` (R4.56). A failed report on an Issue that
// GitHub confirms as deleted can never succeed, so that job is acked without it. When
// the host cannot finish a job for a passing reason (no token, GitHub or the Worker
// unavailable), the job is held:
// it stays unacked, so the Worker keeps it as its subject's running job, and it shows
// as held in the status feed. It continues on the next host event (a `hello`, a job
// message, a job ending), its replay or a restart; no timer retries it.
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { childEnvironment } from "../agent/environment.ts";
import { pullImage } from "../action/pull-image.ts";
import type { ActingClient } from "../github/client.ts";
import { isIssueDeleted } from "../github/issue-state.ts";
import type { IssueRef } from "../github/repo.ts";
import type { LogLine, Wait } from "../github/retry.ts";
import { gitAuthEnvironment, type GitRunner, redactToken } from "../stages/git.ts";
import { codeOf, describeFailure, reportJobFailed } from "../stages/pending.ts";
import { HostError } from "./errors.ts";
import { removeTree } from "./files.ts";
import { type HostJob, type InvalidJob, isLight, jobReference } from "./job.ts";
import { JobLog, logPath, pruneLogs } from "./job-log.ts";
import { containerSocketPath, type JobSocket, type JobSocketDeps, socketName }
  from "./job-socket.ts";
import { containerName, labelPrefix, type Podman } from "./podman.ts";
import type { HostSettings } from "./settings.ts";
import type { StatusJob } from "./status.ts";
import type { JobToken, WorkerAnswer } from "./worker-api.ts";

export interface HostDeps {
  settings: HostSettings;
  worker: {
    token(id: string): Promise<JobToken>;
    done(id: string, result: string): Promise<void>;
    call(method: string, path: string, body?: unknown): Promise<WorkerAnswer>;
  };
  podman: Podman;
  git: GitRunner;
  /** A client for `token` that writes as the App bot `login` (R4.34). */
  connect: (token: string, login: string, log: LogLine) => Promise<ActingClient>;
  report: typeof reportJobFailed;
  openSocket: (path: string, deps: JobSocketDeps) => Promise<JobSocket>;
  wait: Wait;
  now: () => number;
  /** The service log. */
  log: LogLine;
  /** The Worker refused the host key while minting a token. */
  onKeyRefused(): void;
  /** The jobs changed; the status feed is rewritten. */
  onChange(): void;
}

/** How a job ended: the result `done` carries, and the cause of a failure. */
interface Outcome {
  result: string;
  failed: boolean;
  cause?: Error;
}

interface Entry {
  job: HostJob;
  state: "running" | "held";
  code?: string;
  startedAt: number;
  token?: JobToken;
  outcome?: Outcome;
  /** The failure report is written; a resumed job does not write it again. */
  reported?: boolean;
}

/** A job token used for a report must be good for at least this long. */
const tokenMarginMs = 5 * 60 * 1000;

const success: Outcome = { result: "success", failed: false };

/** A failure in steps 3 to 6; every error there is an `Error`. */
function failure(error: unknown): Outcome {
  const cause = error as Error;
  return { result: codeOf(cause) ?? "HOST_JOB_FAILED", failed: true, cause };
}

function exitOutcome(code: number): Outcome {
  return code === 0 ? success : { result: "JOB_FAILED", failed: true };
}

/** Thrown inside a run when the job is held or handed back; the entry says which. */
class Stop extends Error {}

export class Host {
  readonly #deps: HostDeps;
  readonly #jobs = new Map<string, Entry>();
  readonly #running = new Set<Promise<void>>();

  constructor(deps: HostDeps) {
    this.#deps = deps;
  }

  /** The running and held jobs, for the status feed. */
  jobs(): StatusJob[] {
    const { dir } = this.#deps.settings;
    return [...this.#jobs.values()].map(({ job, state, code, startedAt }) => ({
      id: job.id,
      repo: job.repo,
      ...(job.issue === undefined ? { sha: job.sha } : { issue: job.issue }),
      stage: job.stage,
      ...(job.provider === undefined ? {} : { provider: job.provider }),
      state,
      ...(code === undefined ? {} : { code }),
      startedAt: new Date(startedAt).toISOString(),
      log: logPath(dir, job.id),
    }));
  }

  /** Resolves once no job is running (held ones stay held). */
  async idle(): Promise<void> {
    while (this.#running.size > 0) {
      await Promise.all(this.#running);
    }
  }

  /**
   * A job from the Worker. A job still running is a replay and is ignored; a held job
   * continues; any other starts now.
   */
  handle(job: HostJob): void {
    const entry = this.#jobs.get(job.id);
    if (entry?.state === "running") {
      return;
    }
    if (entry === undefined) {
      this.#jobs.set(job.id, { job, state: "running", startedAt: this.#deps.now() });
    }
    this.#start(job.id);
  }

  /** A host event: every held job continues. */
  continueHeld(): void {
    for (const [id, entry] of this.#jobs) {
      if (entry.state === "held") {
        this.#start(id);
      }
    }
  }

  /** A job message that is no valid job: acked with `JOB_INVALID` when it has an id. */
  async rejectInvalid(error: InvalidJob): Promise<void> {
    this.#deps.log(`JOB_INVALID: ${error.message}`);
    if (error.id === undefined) {
      return;
    }
    try {
      await this.#deps.worker.done(error.id, "JOB_INVALID");
    } catch (failed) {
      this.#deps.log(`job ${error.id}: ${describeFailure(failed)}`);
    }
  }

  /** On start: every exited job container of this host is reported and acked. */
  async sweep(): Promise<void> {
    const jobs = await this.#deps.podman.exitedJobs(this.#deps.settings.user);
    for (const job of jobs) {
      this.handle(job);
    }
  }

  #start(id: string): void {
    const entry = this.#jobs.get(id)!;
    entry.state = "running";
    delete entry.code;
    this.#deps.onChange();
    const run = this.#execute(entry).finally(() => {
      this.#running.delete(run);
      this.#deps.onChange();
    });
    this.#running.add(run);
  }

  #jobDir(id: string): string {
    return join(this.#deps.settings.dir, "jobs", id);
  }

  async #execute(entry: Entry): Promise<void> {
    const { dir } = this.#deps.settings;
    const { id } = entry.job;
    let log: JobLog;
    try {
      await mkdir(join(dir, "logs"), { recursive: true });
      await pruneLogs(join(dir, "logs"), this.#deps.now()).catch(() => undefined);
      log = new JobLog(logPath(dir, id), () => this.#deps.now());
    } catch (error) {
      // Without its log the job cannot run; it is held and the service log says why.
      // These are file-system errors, which always carry their code (such as EACCES).
      this.#hold(entry, codeOf(error)!, undefined, error);
      return;
    }
    try {
      await this.#run(entry, log);
    } catch (error) {
      if (!(error instanceof Stop)) {
        this.#hold(entry, codeOf(error) ?? "HOST_JOB_FAILED", log, error);
      }
    } finally {
      log.close();
    }
    if (!this.#jobs.has(id)) {
      // The job left the host: a host event for the jobs that are held.
      this.continueHeld();
    }
  }

  /** Steps 1 to 8 of a job; a held or handed-back job ends with `Stop`. */
  async #run(entry: Entry, log: JobLog): Promise<void> {
    const { job } = entry;
    entry.outcome ??= await this.#outcome(entry, log);
    const { outcome } = entry;
    if (outcome.failed && job.issue !== undefined && entry.reported !== true) {
      await this.#report(entry, outcome, log);
    }
    await this.#ack(entry, outcome.result, log);
  }

  /** Runs or re-attaches the job's container and returns how it ended. */
  async #outcome(entry: Entry, log: JobLog): Promise<Outcome> {
    const { job } = entry;
    const name = containerName(job.id);
    let found;
    try {
      found = await this.#deps.podman.state(name);
    } catch (error) {
      log.line(describeFailure(error));
      return failure(error);
    }
    if (found !== undefined && !found.running) {
      log.line(`Found the exited container ${name} (exit code ${found.exitCode})`);
      return exitOutcome(found.exitCode);
    }
    if (found !== undefined) {
      log.line(`Re-attached to the running container ${name}`);
      return this.#follow(entry, log);
    }
    const token = await this.#token(entry, log, "APP_NOT_INSTALLED");
    let socket: JobSocket;
    try {
      socket = await this.#prepare(entry, token, log);
    } catch (error) {
      log.line(describeFailure(error));
      return failure(error);
    }
    return this.#follow(entry, log, socket);
  }

  /**
   * Serves the job socket while the container runs, streams its output into the log
   * and returns its exit. When Podman cannot tell, the job is held. `opened` is the
   * socket of a container this run started; a re-attach opens it again.
   */
  async #follow(entry: Entry, log: JobLog, opened?: JobSocket): Promise<Outcome> {
    const name = containerName(entry.job.id);
    const socket = opened ?? (await this.#openSocket(entry, log));
    let code: number;
    try {
      await this.#deps.podman.follow(name, log.sink);
      code = await this.#deps.podman.wait(name);
    } catch (error) {
      await socket.close();
      this.#hold(entry, codeOf(error) ?? "HOST_PODMAN_FAILED", log, error);
      throw new Stop();
    }
    await socket.close();
    log.line(`The container exited with code ${code}`);
    return exitOutcome(code);
  }

  #openSocket(entry: Entry, log: JobLog): Promise<JobSocket> {
    const path = join(this.#jobDir(entry.job.id), "out", socketName);
    return this.#deps.openSocket(path, {
      job: entry.job,
      call: (method, route, body) => this.#deps.worker.call(method, route, body),
      log: (line) => log.line(line),
    });
  }

  /**
   * The job's token (step 2), kept on the entry. `JOB_NOT_YOURS` drops the job,
   * `HOST_KEY_INVALID` stops the link, `APP_NOT_INSTALLED` acks it with `noApp`, and
   * any other failure holds it; each ends the run with `Stop`.
   */
  async #token(entry: Entry, log: JobLog, noApp: string): Promise<JobToken> {
    const { id } = entry.job;
    let token: JobToken;
    try {
      token = await this.#deps.worker.token(id);
    } catch (error) {
      const code = codeOf(error);
      log.line(`No job token: ${describeFailure(error)}`);
      if (code === "JOB_NOT_YOURS") {
        log.line("The Worker no longer runs this job on this host; nothing is reported");
        await this.#cleanUp(entry, log);
      } else if (code === "HOST_KEY_INVALID") {
        this.#jobs.delete(id);
        this.#deps.onKeyRefused();
      } else if (code === "APP_NOT_INSTALLED") {
        log.line("Install the Nibfin App on the repository; the next event wakes it");
        await this.#ack(entry, noApp, log);
      } else {
        this.#hold(entry, code ?? "HOST_WORKER_UNREACHABLE", log);
      }
      throw new Stop();
    }
    entry.token = token;
    log.mask(token.token);
    log.line(`Got a job token for ${entry.job.repo} as ${token.bot.login}`);
    return token;
  }

  /**
   * Steps 3 to 6: directories, checkout, image, then the job socket and the container
   * start. Returns the open socket.
   */
  async #prepare(entry: Entry, token: JobToken, log: JobLog): Promise<JobSocket> {
    const { job } = entry;
    const { settings } = this.#deps;
    const provider = isLight(job.stage)
      ? undefined
      : settings.providers.find((p) => p.name === job.provider);
    if (!isLight(job.stage) && provider === undefined) {
      throw new HostError(
        "HOST_PROVIDER_UNKNOWN",
        `This host has no ${job.provider ?? "(none)"} provider in its settings`,
      );
    }
    const jobDir = this.#jobDir(job.id);
    await removeTree(jobDir);
    await mkdir(join(jobDir, "out"), { recursive: true });
    if (provider !== undefined) {
      await this.#clone(job, token.token, jobDir, log);
    }
    const podman = this.#deps.podman;
    await pullImage(settings.image, {
      podman: podman.runner,
      env: podman.env,
      wait: this.#deps.wait,
      log: (line) => log.line(line),
      stdout: log.sink,
      stderr: log.sink,
    });
    const ref = await podman.resolveImage(settings.image);
    log.line(`Nibfin image: ${ref}`);
    if (provider !== undefined) {
      await podman.pruneOthers(ref, (line) => log.line(line));
    }
    const socket = await this.#openSocket(entry, log);
    try {
      const args = runArgs(job, settings, jobDir, ref, provider?.model);
      await podman.start(args, {
        NIBFIN_GITHUB_TOKEN: token.token,
        NIBFIN_GITHUB_BOT: token.bot.login,
        NIBFIN_JOB: JSON.stringify(job),
      }, log.sink);
    } catch (error) {
      await socket.close();
      throw error;
    }
    log.line(`Started the container ${containerName(job.id)}`);
    return socket;
  }

  /** A shallow clone of the job's repository with the token only in Git's env. */
  async #clone(job: HostJob, token: string, jobDir: string, log: JobLog) {
    const url = `https://github.com/${job.repo}.git`;
    const args = [
      "-c", "core.hooksPath=/dev/null",
      "-c", "credential.helper=",
      "clone", "--quiet", "--depth", "1", "--no-tags", "--template=",
      url, join(jobDir, "workspace"),
    ];
    const env = childEnvironment(process.env, {
      GIT_TERMINAL_PROMPT: "0",
      ...gitAuthEnvironment(token, url),
    });
    const output = await this.#deps.git({ args, cwd: jobDir, env });
    if (output.exitCode !== 0) {
      const stderr = redactToken(output.stderr, token);
      log.sink.write(stderr);
      throw new HostError(
        "STAGE_GIT_FAILED",
        `git clone ${job.repo} failed: ${stderr.trim()}`,
      );
    }
    log.line(`Checked out ${job.repo}`);
  }

  /**
   * Step 7: `pending` on the Issue with the failure's cause and the job id as the
   * run (R5.7, R4.59), written as the App bot. A failed report holds the job, unless
   * GitHub confirms that the Issue is deleted: then nothing can be written there and
   * the job goes on to its `done`.
   */
  async #report(entry: Entry, outcome: Outcome, log: JobLog): Promise<void> {
    const { job } = entry;
    const now = this.#deps.now();
    const token = entry.token !== undefined && entry.token.expiresAt - now > tokenMarginMs
      ? entry.token
      : await this.#token(entry, log, outcome.result);
    const [owner, repo] = job.repo.split("/");
    const issue = { owner, repo, number: job.issue! };
    const line = (text: string) => log.line(text);
    let client: ActingClient | undefined;
    try {
      client = await this.#deps.connect(token.token, token.bot.login, line);
      const wrote = await this.#deps.report(
        client, issue, job.stage, outcome.cause, jobReference(job.id), line,
      );
      log.line(wrote ? "Added pending to the Issue" : "Nibfin's stop stands as it is");
    } catch (error) {
      log.line(describeFailure(error));
      if (client === undefined || !(await this.#issueDeleted(client, issue, log))) {
        this.#hold(entry, codeOf(error) ?? "GITHUB_UNAVAILABLE", log);
        throw new Stop();
      }
      log.line(
        `The Issue is deleted, so no pending could be added for ${outcome.result}`,
      );
    }
    entry.reported = true;
  }

  /** Whether the Issue is confirmed deleted; a check that fails confirms nothing. */
  async #issueDeleted(
    client: ActingClient,
    issue: IssueRef,
    log: JobLog,
  ): Promise<boolean> {
    try {
      return await isIssueDeleted(client, issue);
    } catch (error) {
      log.line(describeFailure(error));
      return false;
    }
  }

  /** Step 8: `done`, then the container and the job directory are removed. */
  async #ack(entry: Entry, result: string, log: JobLog): Promise<void> {
    try {
      await this.#deps.worker.done(entry.job.id, result);
    } catch (error) {
      this.#hold(entry, codeOf(error) ?? "HOST_WORKER_UNREACHABLE", log, error);
      throw new Stop();
    }
    log.line(`Reported ${result} to the Worker`);
    await this.#cleanUp(entry, log);
  }

  async #cleanUp(entry: Entry, log: JobLog): Promise<void> {
    const { id } = entry.job;
    await this.#deps.podman.remove(containerName(id)).catch((error: unknown) => {
      log.line(`Kept the container: ${describeFailure(error)}`);
    });
    await removeTree(this.#jobDir(id)).catch((error: unknown) => {
      log.line(`Kept the job directory: ${describeFailure(error)}`);
    });
    this.#jobs.delete(id);
  }

  /** Holds the job; `log` is absent when the job log could not be opened. */
  #hold(entry: Entry, code: string, log: JobLog | undefined, error?: unknown): void {
    const line = (text: string) =>
      log === undefined ? this.#deps.log(`job ${entry.job.id}: ${text}`) : log.line(text);
    if (error !== undefined) {
      line(describeFailure(error));
    }
    entry.state = "held";
    entry.code = code;
    line(`Held with ${code}; it continues on the next host event`);
    this.#deps.log(`job ${entry.job.id}: held with ${code}`);
  }
}

/** The `podman run` arguments for the job's stage, after `run --detach`. */
export function runArgs(
  job: HostJob,
  settings: HostSettings,
  jobDir: string,
  ref: string,
  model: string | undefined,
): string[] {
  const labels = [
    ["repo", job.repo],
    ["issue", job.issue?.toString()],
    ["sha", job.sha],
    ["job", job.id],
    ["stage", job.stage],
    ["provider", job.provider],
    ["user", String(settings.user)],
  ].flatMap(([name, value]) =>
    value === undefined ? [] : ["--label", `${labelPrefix}.${name}=${value}`]);
  const args = [
    "--name", containerName(job.id),
    "--userns=keep-id:uid=1000,gid=1000",
    ...labels,
    "--volume", `${join(jobDir, "out")}:/nibfin/out:Z`,
    "--env", "NIBFIN_GITHUB_TOKEN",
    "--env", "NIBFIN_GITHUB_BOT",
    "--env", "NIBFIN_JOB",
    "--env", `NIBFIN_HOST_SOCKET=${containerSocketPath}`,
  ];
  const target = job.issue === undefined
    ? ["--sha", job.sha!]
    : ["--issue", String(job.issue)];
  if (job.stage === "route") {
    return [...args, ref, "nibfin", "route", "--repo", job.repo, ...target];
  }
  const next = ["--env", "NIBFIN_NEXT_FILE=/nibfin/out/next.json"];
  if (job.stage === "finish") {
    return [...args, ...next, ref, "nibfin", "run", "--stage", "finish",
      "--repo", job.repo, ...target];
  }
  const { limits } = settings;
  const provider = job.provider!;
  return [
    ...args,
    ...(limits.enabled
      ? ["--pids-limit", String(limits.pids), "--memory", limits.memory,
          "--cpus", limits.cpus, "--cgroup-conf", `memory.high=${limits.memoryHigh}`]
      : []),
    "--volume", `${join(jobDir, "workspace")}:/workspace:Z`,
    "--volume", `nibfin-home-${provider}:/nibfin/home`,
    "--volume", "nibfin-tools:/nibfin/tools",
    ...next,
    "--env", "NIBFIN_AGENT_HOME=/nibfin/home",
    "--env", "NIBFIN_WORKSPACE=/workspace",
    "--env", "NIBFIN_TOOL_CACHE=/nibfin/tools",
    "--env", `NIBFIN_MEMORY_REQUIRED=${limits.memory}`,
    ref, "nibfin", "run", "--stage", job.stage, "--repo", job.repo, ...target,
    "--provider", provider,
    ...(model === undefined ? [] : ["--model", model]),
    ...(job.reason === undefined ? [] : ["--reason", job.reason]),
  ];
}
