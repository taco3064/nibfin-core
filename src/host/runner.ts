// How nibfin-host runs the jobs the Worker pushes: each one in its own rootless Podman
// container from the Nibfin image (check out, pull, `podman run`, clean up), then a
// failure report on the Issue and the job's `done`.
// Light jobs (`route`, `finish`) start at once (R5.70). An agent job takes a slot of
// its provider (R5.79) and a job that runs one verification stage a verification slot
// (R5.94), from the pool all connections of the host share (`slots.ts`); when that has
// none free the job waits. A verification stage's container gets a checkout of the
// commit to verify and no token or job socket; the host writes its result on that
// commit.
//
// A host serves each Worker it is connected to with one `Host` of its own. A named
// connection runs only verification stages, with job directories, logs, a tool cache
// and container labels of its own (R5.100, R5.102).
//
// A job leaves the host after `done` (R4.56), or when the Worker no longer runs it
// here. A failed report on an Issue that GitHub confirms as deleted can never succeed,
// so that job is acked without it. When the host cannot finish a job for a passing
// reason (no token, GitHub or the Worker unavailable), the job is held: it stays
// unacked, so the Worker keeps it as its subject's running job, and it shows as held
// in the status feed with its cause. It continues on the next host event (a `hello`,
// a job message, a job ending), its replay or a restart; no timer retries it.
//
// The Worker takes a job back from a host that was offline too long and tells it to
// stop that job (R4.62). The job's container and directory are removed, nothing of the
// job is written to GitHub any more, and the stop is acked.
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { childEnvironment } from "../agent/environment.ts";
import { pullImage } from "./pull-image.ts";
import type { ActingClient } from "../github/client.ts";
import { isIssueDeleted } from "../github/issue-state.ts";
import type { IssueRef } from "../github/repo.ts";
import type { writeVerifyStatus } from "../github/verification.ts";
import type { LogLine, Wait } from "../github/retry.ts";
import { gitAuthEnvironment, type GitRunner, redactToken } from "../stages/git.ts";
import { codeOf, describeFailure, reportJobFailed } from "../stages/pending.ts";
import { describeResult } from "../verify/round.ts";
import { HostError } from "./errors.ts";
import { removeTree } from "./files.ts";
import { type HostJob, InvalidJob, isLight, jobReference } from "./job.ts";
import { JobLog, logPath, pruneLogs } from "./job-log.ts";
import { containerSocketPath, type JobSocket, type JobSocketDeps, socketName }
  from "./job-socket.ts";
import {
  containerName,
  type ContainerRun,
  hostLabel,
  kindOf,
  labelPrefix,
  type Podman,
} from "./podman.ts";
import { connectionDir, type HostSettings } from "./settings.ts";
import { type SlotPool, verificationKind } from "./slots.ts";
import type { StatusJob } from "./status.ts";
import { appendUsage } from "./usage.ts";
import type { JobToken, WorkerAnswer } from "./worker-api.ts";

export interface HostDeps {
  settings: HostSettings;
  /** The named connection this serves; absent for the default connection. */
  connection?: string;
  /** The slots shared with the host's other connections. */
  pool: SlotPool;
  worker: {
    token(id: string): Promise<JobToken>;
    done(id: string, result: string): Promise<void>;
    call(
      method: string,
      path: string,
      body?: unknown,
      signal?: AbortSignal,
    ): Promise<WorkerAnswer>;
  };
  podman: Podman;
  git: GitRunner;
  /**
   * A client for `token` that writes as the App bot `login` (R4.34); once `signal`
   * aborts, it sends no further request.
   */
  connect: (
    token: string,
    login: string,
    log: LogLine,
    signal: AbortSignal,
  ) => Promise<ActingClient>;
  report: typeof reportJobFailed;
  /** Writes the result of a verification stage on its commit. */
  writeStatus: typeof writeVerifyStatus;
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
  /** The exit code of a container that ran and failed. */
  exit?: number;
}

interface Entry {
  job: HostJob;
  state: "running" | "held" | "waiting";
  /** Set once Podman said that a waiting job has no container. */
  absent?: boolean;
  /** The job's usage record is written. */
  recorded?: boolean;
  code?: string;
  /** Why the job is held: the original cause, masked, and the next step. */
  reason?: string;
  startedAt: number;
  token?: JobToken;
  outcome?: Outcome;
  /**
   * The failure report or the stage's result is written; a resumed job does not write
   * it again.
   */
  reported?: boolean;
  /**
   * Aborted once the Worker told the host to stop the job. The job then does no more
   * work: no GitHub request, no relayed wake, no report and no result of its own.
   */
  stop: AbortController;
  /** A stopped job's container is removed: it takes no slot and is not listed. */
  freed?: boolean;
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
  return code === 0 ? success : { result: "JOB_FAILED", failed: true, exit: code };
}

/** What a job without a job socket closes in its place. */
const noSocket: JobSocket = { close: () => Promise.resolve() };

/** The CPU weight of a verification stage's container; agent jobs keep 100 (R5.95). */
const verifyCpuWeight = 10;

/** Thrown inside a run that ends early: the job is held, handed back or stopped. */
class Stop extends Error {}

/** The result that acks a stop notice. */
const stoppedResult = "JOB_STOPPED";

/** The slot a job takes: its provider's, a verification slot, or none. */
function slotKind(job: HostJob): string | undefined {
  const kind = kindOf(job);
  if (kind === undefined) {
    return undefined;
  }
  return kind === "verification" ? verificationKind : job.provider;
}

function isStopped(entry: Entry): boolean {
  return entry.stop.signal.aborted;
}

/** Ends the run of a job the host was told to stop, before it does anything more. */
function unlessStopped(entry: Entry): void {
  if (isStopped(entry)) {
    throw new Stop();
  }
}

export class Host {
  readonly #deps: HostDeps;
  readonly #jobs = new Map<string, Entry>();
  readonly #running = new Set<Promise<void>>();
  /** The container removals of stops under way, by job id; each gives a failure. */
  readonly #removals = new Map<string, Promise<string | undefined>>();

  constructor(deps: HostDeps) {
    this.#deps = deps;
  }

  /** Where this connection's job directories, logs and tool cache live. */
  get #dir(): string {
    return connectionDir(this.#deps.settings.dir, this.#deps.connection);
  }

  /** This connection's name in the pool. */
  get #owner(): string {
    return this.#deps.connection ?? "";
  }

  /** The running, waiting and held jobs, for the status feed. */
  jobs(): StatusJob[] {
    const { connection } = this.#deps;
    const listed = [...this.#jobs.values()].filter(({ freed }) => freed !== true);
    return listed.map(({ job, state, code, reason, startedAt }) => ({
      id: job.id,
      ...(connection === undefined ? {} : { connection }),
      repo: job.repo,
      ...(job.issue === undefined ? {} : { issue: job.issue }),
      ...(job.sha === undefined ? {} : { sha: job.sha }),
      stage: job.stage,
      ...(job.provider === undefined ? {} : { provider: job.provider }),
      ...(job.verifyStage === undefined ? {} : { verifyStage: job.verifyStage }),
      state,
      ...(code === undefined ? {} : { code }),
      ...(reason === undefined ? {} : { reason }),
      startedAt: new Date(startedAt).toISOString(),
      log: logPath(this.#dir, job.id),
    }));
  }

  /** Resolves once no job is running (held ones stay held). */
  async idle(): Promise<void> {
    while (this.#running.size > 0) {
      await Promise.all(this.#running);
    }
  }

  /**
   * A job from the Worker. A job still running or waiting is a replay and is ignored,
   * keeping its place, as is one being stopped; a held job continues in the slot it
   * kept. A new job starts now, or waits for a slot of its kind. One that has already
   * `started`, as an exited container found on start, takes its slot at once. A named
   * connection takes only verification stages.
   */
  handle(job: HostJob, started = false): void {
    if (this.#deps.connection !== undefined && job.verifyStage === undefined) {
      const why = "a hosting connection takes only verification stages";
      void this.rejectInvalid(new InvalidJob(job.id, why));
      return;
    }
    const known = this.#jobs.get(job.id);
    if (known !== undefined) {
      if (known.state === "held" && !isStopped(known)) {
        this.#start(job.id);
      }
      return;
    }
    const entry: Entry = {
      job,
      state: "waiting",
      startedAt: this.#deps.now(),
      stop: new AbortController(),
    };
    this.#jobs.set(job.id, entry);
    const kind = slotKind(job);
    const { pool } = this.#deps;
    if (kind !== undefined && started) {
      pool.claim(this.#owner, job.id, kind);
    } else if (kind !== undefined &&
      !pool.request(this.#owner, job.id, kind, () => this.#start(job.id))) {
      this.#deps.log(`job ${job.id}: waiting for a free slot`);
      this.#deps.onChange();
      this.#track(this.#findContainer(entry, kind));
      return;
    }
    this.#start(job.id);
  }

  /**
   * A job that has to wait may have started before a restart. When its container
   * exists, it takes its slot at once.
   */
  async #findContainer(entry: Entry, kind: string): Promise<void> {
    const { id } = entry.job;
    let found;
    try {
      found = await this.#deps.podman.state(containerName(id));
    } catch (error) {
      // It keeps waiting; its run reads the container again.
      this.#deps.log(`job ${id}: ${describeFailure(error)}`);
      return;
    }
    // Meanwhile a slot may have freed, or a stop may have taken the job out.
    if (this.#jobs.get(id) !== entry || entry.state !== "waiting") {
      return;
    }
    if (found === undefined) {
      entry.absent = true;
      return;
    }
    this.#deps.pool.claim(this.#owner, id, kind);
    this.#start(id);
  }

  /** A host event: every held job continues, except one being stopped. */
  continueHeld(): void {
    for (const [id, entry] of this.#jobs) {
      if (entry.state === "held" && !isStopped(entry)) {
        this.#start(id);
      }
    }
  }

  /**
   * The Worker took the job `id` back (R4.62): marks it stopped, removes its container
   * and directory, frees its slot and acks the stop with `done`. It never waits for the
   * job's run, because a clone, pull or Podman call may not return: a run still under
   * way cleans up again and acks whenever it ends. A held job, and an id this host does
   * not know (such as a container left from before a restart), have no such run. When
   * the container cannot be removed, the stop stays unacked, so the Worker sends it
   * again with the next `hello`.
   */
  async stop(id: string): Promise<void> {
    const entry = this.#jobs.get(id);
    if (entry?.state === "waiting") {
      // Out of the wait first, so that no freed slot starts it. It has no run.
      entry.state = "held";
      entry.freed = true;
      this.#deps.pool.release(this.#owner, id);
      if (entry.absent === true) {
        entry.stop.abort();
        this.#deps.log(`job ${id}: stopped, as the Worker took it back`);
        await this.#acknowledge(id);
        this.continueHeld();
        return;
      }
    }
    const running = entry?.state === "running";
    // Both happen before the first `await`: the job takes no step unmarked after this
    // call, and a job that arrives next sees the removal under way.
    entry?.stop.abort();
    const removal = this.#removals.get(id) ?? this.#startRemoval(id);
    this.#deps.log(`job ${id}: stopped, as the Worker took it back`);
    const failed = await removal;
    if (running && entry.state !== "running") {
      // The run ended meanwhile and settled the job with a removal of its own, which
      // came after anything the run created.
      return;
    }
    if (failed !== undefined) {
      // A run under way tries again when it ends.
      if (entry !== undefined && !running) {
        this.#keep(entry, failed);
      }
      return;
    }
    await this.#release(id, entry);
    // A run under way acks the stop when it ends.
    if (!running) {
      await this.#acknowledge(id);
    }
    this.continueHeld();
  }

  #startRemoval(id: string): Promise<string | undefined> {
    const removal = this.#removeStopped(id).finally(() => this.#removals.delete(id));
    this.#removals.set(id, removal);
    return removal;
  }

  /**
   * Removes a stopped job's container; returns the failure's code if it cannot. The
   * usage of a container that goes this way is recorded, as no run will end it.
   */
  async #removeStopped(id: string): Promise<string | undefined> {
    const entry = this.#jobs.get(id);
    try {
      const ran = entry?.recorded === true
        ? undefined
        : await this.#deps.podman.ran(containerName(id));
      await this.#deps.podman.remove(containerName(id));
      if (ran !== undefined) {
        this.#record(id, entry, ran);
      }
      return undefined;
    } catch (error) {
      this.#deps.log(`job ${id}: kept the container: ${describeFailure(error)}`);
      return codeOf(error) ?? "HOST_PODMAN_FAILED";
    }
  }

  /**
   * A stopped job without a run whose container could not be removed: it stays listed
   * with the cause, because the container may still run.
   */
  #keep(entry: Entry, code: string): void {
    entry.state = "held";
    entry.code = code;
    // The cause of an earlier hold no longer says why the job waits.
    delete entry.reason;
    delete entry.freed;
    const kind = slotKind(entry.job);
    if (kind !== undefined) {
      this.#deps.pool.claim(this.#owner, entry.job.id, kind);
    }
    this.#deps.onChange();
  }

  /** A stopped job's container is gone: its slot is free and its directory goes. */
  async #release(id: string, entry: Entry | undefined): Promise<void> {
    if (entry !== undefined) {
      entry.freed = true;
      this.#deps.onChange();
    }
    this.#deps.pool.release(this.#owner, id);
    await removeTree(this.#jobDir(id)).catch((error: unknown) => {
      this.#deps.log(`job ${id}: kept the job directory: ${describeFailure(error)}`);
    });
  }

  /** The job leaves the host, and its slot goes to the next job waiting for it. */
  #forget(id: string): void {
    this.#jobs.delete(id);
    this.#deps.pool.release(this.#owner, id);
  }

  /** Forgets a stopped job and acks its stop; after a lost ack the stop comes again. */
  async #acknowledge(id: string): Promise<void> {
    this.#forget(id);
    this.#deps.onChange();
    try {
      await this.#deps.worker.done(id, stoppedResult);
    } catch (error) {
      this.#deps.log(`job ${id}: ${describeFailure(error)}`);
    }
  }

  /**
   * The run of a stopped job ended. It may have created the container or directory
   * after the stop removed them, so they are removed once more before the stop is
   * acked.
   */
  async #finishStopped(entry: Entry): Promise<void> {
    const { id } = entry.job;
    // The run is over, whatever it left in the state.
    entry.state = "held";
    const failed = await this.#removeStopped(id);
    if (failed !== undefined) {
      this.#keep(entry, failed);
      return;
    }
    await this.#release(id, entry);
    await this.#acknowledge(id);
    this.continueHeld();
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

  /** On start: every exited job container of this connection is reported and acked. */
  async sweep(): Promise<void> {
    const { podman, settings, connection } = this.#deps;
    for (const job of await podman.exitedJobs(settings, connection)) {
      this.handle(job, true);
    }
  }

  #start(id: string): void {
    const entry = this.#jobs.get(id)!;
    if (entry.state === "waiting") {
      entry.startedAt = this.#deps.now();
    }
    entry.state = "running";
    delete entry.code;
    delete entry.reason;
    this.#deps.onChange();
    this.#track(this.#execute(entry).finally(() => this.#deps.onChange()));
  }

  /** Keeps `work` among what `idle` waits for. */
  #track(work: Promise<void>): void {
    const tracked: Promise<void> = work.finally(() => this.#running.delete(tracked));
    this.#running.add(tracked);
  }

  #jobDir(id: string): string {
    return join(this.#dir, "jobs", id);
  }

  async #execute(entry: Entry): Promise<void> {
    const dir = this.#dir;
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
      if (isStopped(entry)) {
        await this.#finishStopped(entry);
      }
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
    if (isStopped(entry)) {
      await this.#finishStopped(entry);
    } else if (!this.#jobs.has(id)) {
      // The job left the host: a host event for the jobs that are held.
      this.continueHeld();
    }
  }

  /** Steps 1 to 8 of a job; a run that ends early throws `Stop`. */
  async #run(entry: Entry, log: JobLog): Promise<void> {
    const { job } = entry;
    if (entry.outcome === undefined) {
      entry.outcome = await this.#outcome(entry, log);
      // Before the report and `done`, so that a crash after either leaves the record.
      const ran = entry.recorded === true || kindOf(job) === undefined
        ? undefined
        : await this.#deps.podman.ran(containerName(job.id));
      this.#record(job.id, entry, ran);
    }
    unlessStopped(entry);
    const { outcome } = entry;
    if (entry.reported !== true) {
      if (job.verifyStage !== undefined) {
        await this.#recordStage(entry, outcome, log);
        unlessStopped(entry);
      } else if (outcome.failed && job.issue !== undefined) {
        await this.#report(entry, outcome, log);
        unlessStopped(entry);
      }
    }
    await this.#ack(entry, outcome.result, log);
  }

  /**
   * Appends the usage record of an agent or verification job, once. The container's
   * own times come first, so that a restart does not move them; without a container the
   * host's do. A stopped container of a job the host no longer knows is recorded from
   * its labels. A record that cannot be written is logged and holds nothing.
   */
  #record(id: string, entry: Entry | undefined, ran: ContainerRun | undefined): void {
    const kind = entry === undefined ? ran?.kind : kindOf(entry.job);
    if (kind === undefined || entry?.recorded === true) {
      return;
    }
    const { settings, connection, now } = this.#deps;
    const startedAt = ran?.startedAt ?? entry?.startedAt ?? now();
    try {
      appendUsage(settings.dir, {
        ...(connection === undefined ? {} : { connection }),
        job: id,
        kind,
        startedAt: new Date(startedAt).toISOString(),
        endedAt: new Date(ran?.finishedAt ?? now()).toISOString(),
      });
    } catch (error) {
      this.#deps.log(`job ${id}: no usage record: ${describeFailure(error)}`);
    }
    if (entry !== undefined) {
      entry.recorded = true;
    }
  }

  /** Runs or re-attaches the job's container and returns how it ended. */
  async #outcome(entry: Entry, log: JobLog): Promise<Outcome> {
    const { job } = entry;
    const name = containerName(job.id);
    // A stopped job's container must not keep working beside this one. Only removals
    // under way are waited for, never a stopped job's run.
    await Promise.all(this.#removals.values());
    unlessStopped(entry);
    let found;
    try {
      found = await this.#deps.podman.state(name);
    } catch (error) {
      log.line(describeFailure(error));
      return failure(error);
    }
    unlessStopped(entry);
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
      unlessStopped(entry);
      log.line(describeFailure(error));
      return failure(error);
    }
    return this.#follow(entry, log, socket);
  }

  /**
   * Serves the job socket while the container runs, streams its output into the log
   * and returns its exit. When Podman cannot tell, the job is held. `opened` is the
   * socket of a container this run started; a re-attach opens it again. Whatever
   * Podman answers about a stopped job's container is ignored.
   */
  async #follow(entry: Entry, log: JobLog, opened?: JobSocket): Promise<Outcome> {
    const name = containerName(entry.job.id);
    const socket = opened ?? (await this.#openSocket(entry, log));
    let code: number;
    try {
      unlessStopped(entry);
      await this.#deps.podman.follow(name, log.sink);
      unlessStopped(entry);
      code = await this.#deps.podman.wait(name);
    } catch (error) {
      await socket.close();
      unlessStopped(entry);
      this.#hold(entry, codeOf(error) ?? "HOST_PODMAN_FAILED", log, error);
      throw new Stop();
    }
    await socket.close();
    unlessStopped(entry);
    log.line(`The container exited with code ${code}`);
    return exitOutcome(code);
  }

  #openSocket(entry: Entry, log: JobLog): Promise<JobSocket> {
    // A verification stage runs the repository's command, which must reach no token.
    if (entry.job.verifyStage !== undefined) {
      return Promise.resolve(noSocket);
    }
    const path = join(this.#jobDir(entry.job.id), "out", socketName);
    return this.#deps.openSocket(path, {
      job: entry.job,
      call: async (method, route, body) => {
        const { signal } = entry.stop;
        if (signal.aborted) {
          throw new HostError("HOST_JOB_STOPPED", "The Worker took this job back");
        }
        return this.#deps.worker.call(method, route, body, signal);
      },
      log: (line) => log.line(line),
    });
  }

  /**
   * The job's token (step 2), kept on the entry. `JOB_NOT_YOURS` drops the job, as
   * does `HOST_NOT_ALLOWED`, which a Worker answers a host registered with a code for
   * any job but a verification stage running on it. `HOST_KEY_INVALID` stops the link,
   * `APP_NOT_INSTALLED` acks the job with `noApp`, and any other failure holds it;
   * each ends the run with `Stop`. So does any answer for a job stopped meanwhile, of
   * which only a refused host key still counts.
   */
  async #token(entry: Entry, log: JobLog, noApp: string): Promise<JobToken> {
    const { id } = entry.job;
    let token: JobToken;
    try {
      token = await this.#deps.worker.token(id);
    } catch (error) {
      const code = codeOf(error);
      log.line(`No job token: ${describeFailure(error)}`);
      if (code !== "HOST_KEY_INVALID") {
        unlessStopped(entry);
      }
      if (code === "JOB_NOT_YOURS" || code === "HOST_NOT_ALLOWED") {
        log.line("The Worker no longer runs this job on this host; nothing is reported");
        await this.#cleanUp(entry, log);
      } else if (code === "HOST_KEY_INVALID") {
        this.#forget(id);
        this.#deps.onKeyRefused();
      } else if (code === "APP_NOT_INSTALLED") {
        log.line("Install the Nibfin App on the repository; the next event wakes it");
        await this.#ack(entry, noApp, log);
      } else {
        this.#hold(entry, code ?? "HOST_WORKER_UNREACHABLE", log);
      }
      throw new Stop();
    }
    unlessStopped(entry);
    entry.token = token;
    log.mask(token.token);
    log.line(`Got a job token for ${entry.job.repo} as ${token.bot.login}`);
    return token;
  }

  /**
   * Steps 3 to 6: directories, checkout, image, then the job socket and the container
   * start. Returns the open socket, which a verification stage's job does not have.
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
    if (this.#deps.connection !== undefined) {
      // The source of a bind mount must exist.
      await mkdir(join(this.#dir, "tools"), { recursive: true });
    }
    unlessStopped(entry);
    if (provider !== undefined) {
      await this.#clone(job, token.token, jobDir, log);
      unlessStopped(entry);
    } else if (job.verifyStage !== undefined) {
      await this.#fetchTarget(entry, token.token, jobDir, log);
      unlessStopped(entry);
    }
    const podman = this.#deps.podman;
    await pullImage(settings.image, {
      podman: podman.runner,
      env: podman.env,
      wait: async (seconds) => {
        await this.#deps.wait(seconds);
        unlessStopped(entry);
      },
      log: (line) => log.line(line),
      stdout: log.sink,
      stderr: log.sink,
    });
    unlessStopped(entry);
    const ref = await podman.resolveImage(settings.image);
    unlessStopped(entry);
    log.line(`Nibfin image: ${ref}`);
    if (provider !== undefined) {
      await podman.pruneOthers(ref, (line) => log.line(line));
      unlessStopped(entry);
    }
    const socket = await this.#openSocket(entry, log);
    try {
      unlessStopped(entry);
      const { connection } = this.#deps;
      const args = runArgs(job, settings, jobDir, ref, provider?.model, connection);
      const env: Record<string, string> = {};
      if (job.verifyStage === undefined) {
        env.NIBFIN_GITHUB_TOKEN = token.token;
        env.NIBFIN_GITHUB_BOT = token.bot.login;
        env.NIBFIN_JOB = JSON.stringify(job);
      }
      await podman.start(args, env, log.sink);
      unlessStopped(entry);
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
      "clone", "--quiet", "--depth", "1", "--no-tags", "--template=",
      url, join(jobDir, "workspace"),
    ];
    await this.#git(args, jobDir, { url, token }, `git clone ${job.repo}`, log);
    log.line(`Checked out ${job.repo}`);
  }

  /**
   * A shallow checkout of exactly the commit a verification stage verifies. Only the
   * fetch gets the token, and no remote is stored.
   */
  async #fetchTarget(entry: Entry, token: string, jobDir: string, log: JobLog) {
    const { repo, verifyStage } = entry.job;
    const { target } = verifyStage!;
    const url = `https://github.com/${repo}.git`;
    const workspace = join(jobDir, "workspace");
    const steps = [
      { args: ["init", "--quiet", "--template=", workspace] },
      {
        args: ["-C", workspace, "fetch", "--quiet", "--depth", "1", "--no-tags",
          url, target],
        auth: { url, token },
      },
      { args: ["-C", workspace, "checkout", "--quiet", "--detach", "FETCH_HEAD"] },
    ];
    for (const { args, auth } of steps) {
      const what = `git ${args.includes("fetch") ? "fetch" : "checkout"} ${repo}`;
      await this.#git(args, jobDir, auth, what, log);
      unlessStopped(entry);
    }
    log.line(`Checked out ${repo} at ${target}`);
  }

  /**
   * One Git child without hooks or a credential helper; `auth` puts the token in its
   * environment only. A failure is `STAGE_GIT_FAILED` with Git's error, token masked.
   */
  async #git(
    args: readonly string[],
    cwd: string,
    auth: { url: string; token: string } | undefined,
    what: string,
    log: JobLog,
  ): Promise<void> {
    const env = childEnvironment(process.env, {
      GIT_TERMINAL_PROMPT: "0",
      ...(auth === undefined ? {} : gitAuthEnvironment(auth.token, auth.url)),
    });
    const all = ["-c", "core.hooksPath=/dev/null", "-c", "credential.helper=", ...args];
    const output = await this.#deps.git({ args: all, cwd, env });
    if (output.exitCode !== 0) {
      const stderr = auth === undefined
        ? output.stderr
        : redactToken(output.stderr, auth.token);
      log.sink.write(stderr);
      throw new HostError("STAGE_GIT_FAILED", `${what} failed: ${stderr.trim()}`);
    }
  }

  /**
   * Step 7: `pending` on the Issue with the failure's cause and the job id as the
   * run (R5.7, R4.59), written as the App bot. A failed report holds the job, unless
   * GitHub confirms that the Issue is deleted: then nothing can be written there and
   * the job goes on to its `done`. A stop aborts the client, which cuts off a report
   * under way, and the job is neither held nor checked.
   */
  async #report(entry: Entry, outcome: Outcome, log: JobLog): Promise<void> {
    const { job } = entry;
    const token = await this.#reportToken(entry, outcome, log);
    const [owner, repo] = job.repo.split("/");
    const issue = { owner, repo, number: job.issue! };
    const line = (text: string) => log.line(text);
    let client: ActingClient | undefined;
    try {
      const { signal } = entry.stop;
      client = await this.#deps.connect(token.token, token.bot.login, line, signal);
      unlessStopped(entry);
      const wrote = await this.#deps.report(
        client, issue, job.stage, outcome.cause, jobReference(job.id), line,
      );
      log.line(wrote ? "Added pending to the Issue" : "Nibfin's stop stands as it is");
    } catch (error) {
      unlessStopped(entry);
      log.line(describeFailure(error));
      if (client === undefined || !(await this.#issueDeleted(client, issue, log))) {
        const code = codeOf(error) ?? "GITHUB_UNAVAILABLE";
        this.#hold(entry, code, log, error, reportNext(job.repo));
        throw new Stop();
      }
      log.line(
        `The Issue is deleted, so no pending could be added for ${outcome.result}`,
      );
    }
    entry.reported = true;
  }

  /** The job's token, renewed first when it expires too soon to write with. */
  async #reportToken(entry: Entry, outcome: Outcome, log: JobLog): Promise<JobToken> {
    const left = (entry.token?.expiresAt ?? 0) - this.#deps.now();
    return left > tokenMarginMs
      ? entry.token!
      : this.#token(entry, log, outcome.result);
  }

  /**
   * Step 7 of a verification stage's job: its result as the `Nibfin · verify` status of
   * the commit it verified, written as the App bot. A command that exited 0 passed;
   * a non-zero exit and a stage that could not start both failed (R3.66). A failed
   * write holds the job, and a stop cuts it off.
   */
  async #recordStage(entry: Entry, outcome: Outcome, log: JobLog): Promise<void> {
    const { job } = entry;
    const { stage, target } = job.verifyStage!;
    const token = await this.#reportToken(entry, outcome, log);
    const [owner, repo] = job.repo.split("/");
    const description = describeResult(stage, {
      jobId: job.id,
      ...(outcome.failed ? { code: outcome.result, exit: outcome.exit } : {}),
    });
    try {
      const { signal } = entry.stop;
      const line = (text: string) => log.line(text);
      const client =
        await this.#deps.connect(token.token, token.bot.login, line, signal);
      unlessStopped(entry);
      const status = { state: "pending" as const, description };
      await this.#deps.writeStatus(client, { owner, repo }, target, status);
      log.line(`Wrote "${description}" on ${target}`);
    } catch (error) {
      unlessStopped(entry);
      log.line(describeFailure(error));
      const code = codeOf(error) ?? "GITHUB_UNAVAILABLE";
      this.#hold(entry, code, log, error, resultNext(job.repo));
      throw new Stop();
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

  /**
   * Step 8: `done`, then the container and the job directory are removed. A `done`
   * refused with `JOB_NOT_YOURS` drops the job, as a refused token does.
   */
  async #ack(entry: Entry, result: string, log: JobLog): Promise<void> {
    try {
      await this.#deps.worker.done(entry.job.id, result);
    } catch (error) {
      unlessStopped(entry);
      const code = codeOf(error);
      if (code !== "JOB_NOT_YOURS") {
        this.#hold(entry, code ?? "HOST_WORKER_UNREACHABLE", log, error);
        throw new Stop();
      }
      log.line(describeFailure(error));
      log.line("The Worker no longer runs this job on this host; the job is dropped");
      await this.#cleanUp(entry, log);
      return;
    }
    unlessStopped(entry);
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
    this.#forget(id);
  }

  /**
   * Holds the job; `log` is absent when the job log could not be opened. A stopped job
   * is never held. The kept token is forgotten, so that a continued job asks the Worker
   * again before it writes a report, and learns if the job was taken back meanwhile.
   * With `error`, the entry keeps it as its `reason` for the status feed, masked as
   * the job log masks it and followed by the next step. `reportStep` is that step for
   * a failed report, whose cause the caller has already logged.
   */
  #hold(
    entry: Entry,
    code: string,
    log: JobLog | undefined,
    error?: unknown,
    reportStep?: string,
  ): void {
    if (isStopped(entry)) {
      return;
    }
    delete entry.token;
    const line = (text: string) =>
      log === undefined ? this.#deps.log(`job ${entry.job.id}: ${text}`) : log.line(text);
    const next = reportStep ?? "it continues on the next host event";
    if (error !== undefined) {
      const cause = describeFailure(error);
      if (reportStep === undefined) {
        line(cause);
      }
      // Without a log there is no job token yet, so nothing to mask.
      const masked = log === undefined ? cause : log.redact(cause);
      entry.reason = `${masked.replace(/\s+/g, " ").trim()}; ${next}`;
    }
    entry.state = "held";
    entry.code = code;
    line(`Held with ${code}; ${next}`);
    this.#deps.log(`job ${entry.job.id}: held with ${code}`);
  }
}

/** The next step of a job held because its stage's result could not be written. */
function resultNext(repo: string): string {
  return (
    "the stage's result could not be written or confirmed: fix the Nibfin App's " +
    `access to GitHub for ${repo}. The write is retried on this host's next event ` +
    "(a reconnect, a new job, another job leaving the host) or when nibfin-host " +
    "restarts"
  );
}

/**
 * The next step of a job held because its failure report failed: no timer retries the
 * report (Proposal R1.15), a host event does.
 */
function reportNext(repo: string): string {
  return (
    "pending could not be added or confirmed: fix the Nibfin App's access to " +
    `GitHub for ${repo}. The report is retried on this host's next event (a ` +
    "reconnect, a new job, another job leaving the host) or when nibfin-host restarts"
  );
}

/** The `podman run` arguments for the job's stage, after `run --detach`. */
export function runArgs(
  job: HostJob,
  settings: HostSettings,
  jobDir: string,
  ref: string,
  model: string | undefined,
  connection?: string,
): string[] {
  const labels = [
    ["repo", job.repo],
    ["issue", job.issue?.toString()],
    ["sha", job.sha],
    ["job", job.id],
    ["stage", job.stage],
    ["provider", job.provider],
    ["verify-stage", job.verifyStage?.stage],
    ["verify-target", job.verifyStage?.target],
  ].flatMap(([name, value]) =>
    value === undefined ? [] : ["--label", `${labelPrefix}.${name}=${value}`]);
  labels.push("--label", hostLabel(settings, connection));
  const { limits } = settings;
  const limitArgs = limits.enabled
    ? ["--pids-limit", String(limits.pids), "--memory", limits.memory,
        "--cpus", limits.cpus, "--cgroup-conf", `memory.high=${limits.memoryHigh}`]
    : [];
  const named = [
    "--name", containerName(job.id),
    "--userns=keep-id:uid=1000,gid=1000",
    ...labels,
  ];
  const workspace = ["--volume", `${join(jobDir, "workspace")}:/workspace:Z`];
  // A named connection has a tool cache of its own, shared by its jobs only, so no
  // customer's command can change what another's runs (R5.100).
  const cache = connection === undefined
    ? "nibfin-tools:/nibfin/tools"
    : `${join(connectionDir(settings.dir, connection), "tools")}:/nibfin/tools:z`;
  const tools = ["--volume", cache];
  const toolEnv = [
    "--env", "NIBFIN_WORKSPACE=/workspace",
    "--env", "NIBFIN_TOOL_CACHE=/nibfin/tools",
  ];
  // A verification stage gets the checkout and the tools only: no token, job socket or
  // login (R3.69). Its lower CPU weight is a per-container setting like the limits,
  // so it is left out with them (R6.3).
  if (job.verifyStage !== undefined) {
    const weight = limits.enabled
      ? ["--cgroup-conf", `cpu.weight=${verifyCpuWeight}`]
      : [];
    return [...named, ...limitArgs, ...weight, ...workspace, ...tools, ...toolEnv,
      ref, "nibfin", "verify-run", "--stage", job.verifyStage.stage];
  }
  const args = [
    ...named,
    "--volume", `${join(jobDir, "out")}:/nibfin/out:Z`,
    "--env", "NIBFIN_GITHUB_TOKEN",
    "--env", "NIBFIN_GITHUB_BOT",
    "--env", "NIBFIN_JOB",
    "--env", `NIBFIN_HOST_SOCKET=${containerSocketPath}`,
  ];
  if (job.stage === "verify") {
    return [...args, ref, "nibfin", "verify", "--repo", job.repo];
  }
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
  const provider = job.provider!;
  return [
    ...args,
    ...limitArgs,
    ...workspace,
    "--volume", `nibfin-home-${provider}:/nibfin/home`,
    ...tools,
    ...next,
    "--env", "NIBFIN_AGENT_HOME=/nibfin/home",
    ...toolEnv,
    "--env", `NIBFIN_MEMORY_REQUIRED=${limits.memory}`,
    ref, "nibfin", "run", "--stage", job.stage, "--repo", job.repo, ...target,
    "--provider", provider,
    ...(model === undefined ? [] : ["--model", model]),
    ...(job.reason === undefined ? [] : ["--reason", job.reason]),
  ];
}
