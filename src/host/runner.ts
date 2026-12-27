// How nibfin-host runs the jobs the Worker pushes: each one in its own rootless Podman
// container from the Nibfin image (check out, pull, `podman run`, clean up), then a
// failure report on the Issue and the job's `done`.
// Light jobs (`route`, `finish`) start at once (R5.70). An agent job takes one of the
// station's concurrent jobs (R5.79) and a verification stage job a verification place
// (R5.94), from the pool all connections share (`slots.ts`), or waits for one. A
// verification stage's container gets a checkout of the commit to verify and no token
// or job socket; the host writes its result on that commit.
//
// A host serves each Worker it is connected to with one `Host` of its own. Every named
// connection has job directories, logs and container labels of its own, so that each
// finds its own jobs after a restart. The station owner's connections (the default one
// and `own` ones) run every job with the owner's login and tool cache; a hosting
// connection runs only verification stages, with a tool cache of its own (R5.100,
// R5.102).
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
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pullImage } from "./pull-image.ts";
import type { ActingClient } from "../github/client.ts";
import type { writeVerifyStatus } from "../github/verification.ts";
import type { LogLine, Wait } from "../github/retry.ts";
import type { GitRunner } from "../stages/git.ts";
import {
  codeOf,
  describeFailure,
  reportJobFailed,
} from "../stages/pending.ts";
import { describeResult } from "../verify/round.ts";
import { cloneRepository, fetchTarget } from "./checkout.ts";
import { HostError } from "./errors.ts";
import { closedMeanwhile, issueDeleted } from "./issue-check.ts";
import { removeTree } from "./files.ts";
import { type HostJob, InvalidJob, isLight, jobReference } from "./job.ts";
import { containerfileOf, projectImageOf } from "./job-image.ts";
import { JobLog, logPath, pruneLogs } from "./job-log.ts";
import { readReportedCause } from "./job-result.ts";
import {
  type JobSocket, type JobSocketDeps, noSocket, socketName,
} from "./job-socket.ts";
import {
  exitOutcome, failure, type Outcome, recordedOomKill, reportNext, resultNext,
} from "./outcome.ts";
import {
  containerName,
  type ContainerRun,
  kindOf,
  type Podman,
} from "./podman.ts";
import type { ProjectImages } from "./project-image.ts";
import { proposalFile, runArgs } from "./run-args.ts";
import { connectionDir, type HostSettings, isHosting } from "./settings.ts";
import type { SlotPool } from "./slots.ts";
import { findStarted, startContainer } from "./start-container.ts";
import type { StatusJob } from "./status.ts";
import { appendUsage } from "./usage.ts";
import type { JobProposal, JobToken, WorkerAnswer } from "./worker-api.ts";

export interface HostDeps {
  settings: HostSettings;
  /** The named connection this serves; absent for the default connection. */
  connection?: string;
  /** The places shared with the host's other connections. */
  pool: SlotPool;
  worker: {
    token(id: string): Promise<JobToken>;
    proposal(id: string): Promise<JobProposal | undefined>;
    done(id: string, result: string): Promise<void>;
    call(
      method: string,
      path: string,
      body?: unknown,
      signal?: AbortSignal,
    ): Promise<WorkerAnswer>;
  };
  podman: Podman;
  /** The project images, shared with the host's other connections. */
  images: ProjectImages;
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
  /**
   * Where the job's usage starts without a container, when it waited for a build or
   * ran one: the wait for another job's build counts for no one (R5.101).
   */
  usageFrom?: number;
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
  /** A stopped job's container is removed: it takes no place and is not listed. */
  freed?: boolean;
}

/** A job token used for a report must be good for at least this long. */
const tokenMarginMs = 5 * 60 * 1000;

/** Thrown inside a run that ends early: the job is held, handed back or stopped. */
class Stop extends Error {}

/** The result that acks a stop notice. */
const stoppedResult = "JOB_STOPPED";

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

  /** Whether this connection serves a customer rather than the station's owner. */
  get #hosting(): boolean {
    return isHosting(this.#deps.settings, this.#deps.connection);
  }

  /** Where this connection's job directories and logs live. */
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
   * keeping its place, as is one being stopped; a held job continues in the place it
   * kept. A new job starts now, or waits for a place of its kind. One that has already
   * `started`, as an exited container found on start, takes its place at once. A hosting
   * connection takes only verification stages.
   */
  handle(job: HostJob, started = false): void {
    if (this.#hosting && job.verifyStage === undefined) {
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
    const kind = kindOf(job);
    const { pool } = this.#deps;
    if (kind !== undefined && started) {
      pool.claim(this.#owner, job.id, kind);
    } else if (kind !== undefined &&
      !pool.request(this.#owner, job.id, kind, () => this.#start(job.id))) {
      this.#deps.log(`job ${job.id}: waiting for a free place on this station`);
      this.#deps.onChange();
      this.#track(this.#findContainer(entry, kind));
      return;
    }
    this.#start(job.id);
  }

  /**
   * A job that has to wait may have started before a restart. When its container
   * exists, it takes its place at once.
   */
  async #findContainer(entry: Entry, kind: string): Promise<void> {
    const { id } = entry.job;
    let found;
    try {
      found = await this.#deps.podman.state(this.#container(id));
    } catch (error) {
      // It keeps waiting; its run reads the container again.
      this.#deps.log(`job ${id}: ${describeFailure(error)}`);
      return;
    }
    // Meanwhile a place may have freed, or a stop may have taken the job out.
    if (this.#jobs.get(id) !== entry || entry.state !== "waiting") {
      return;
    }
    // A container that never started takes no place; a stop still removes it.
    if (found === undefined || found.unstarted) {
      entry.absent = found === undefined;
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
   * and directory, frees its place and acks the stop with `done`. It never waits for the
   * job's run, because a clone, pull or Podman call may not return: a run still under
   * way cleans up again and acks whenever it ends. A held job, and an id this host does
   * not know (such as a container left from before a restart), have no such run. When
   * the container cannot be removed, the stop stays unacked, so the Worker sends it
   * again with the next `hello`.
   */
  async stop(id: string): Promise<void> {
    const entry = this.#jobs.get(id);
    if (entry?.state === "waiting") {
      // Out of the wait first, so that no freed place starts it. It has no run.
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
        : await this.#deps.podman.ran(this.#container(id));
      await this.#deps.podman.remove(this.#container(id));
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
    const kind = kindOf(entry.job);
    if (kind !== undefined) {
      this.#deps.pool.claim(this.#owner, entry.job.id, kind);
    }
    this.#deps.onChange();
  }

  /** A stopped job's container is gone: its place is free and its directory goes. */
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

  /** The job leaves the host, and its place goes to the next job waiting for it. */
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

  /** On start: finishes exited job containers and re-attaches running ones. */
  async sweep(): Promise<void> {
    const { podman, settings, connection } = this.#deps;
    for (const job of await podman.startedJobs(settings, connection)) {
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

  /** The name of this connection's container for the job `id`. */
  #container(id: string): string {
    const { settings, connection } = this.#deps;
    return containerName(id, settings, connection);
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
        : await this.#deps.podman.ran(this.#container(job.id));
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
    // The report may have found the Issue closed, which changes the result.
    await this.#ack(entry, entry.outcome.result, log);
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
    // The owner's jobs are not hosting usage, whichever connection sent them (R5.101).
    const customer = this.#hosting ? connection : undefined;
    const startedAt = ran?.startedAt ?? entry?.usageFrom ?? entry?.startedAt ?? now();
    try {
      appendUsage(settings.dir, {
        ...(customer === undefined ? {} : { connection: customer }),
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
    const name = this.#container(job.id);
    // A stopped job's container must not keep working beside this one. Only removals
    // under way are waited for, never a stopped job's run.
    await Promise.all(this.#removals.values());
    unlessStopped(entry);
    let found;
    try {
      found = await findStarted(this.#deps.podman, name, log);
    } catch (error) {
      log.line(describeFailure(error));
      return failure(error);
    }
    unlessStopped(entry);
    if (found !== undefined && !found.running) {
      log.line(`Found the exited container ${name} (exit code ${found.exitCode})`);
      return this.#exited(job, found.exitCode, found.oomKilled);
    }
    if (found !== undefined) {
      log.line(`Re-attached to the running container ${name}`);
      return this.#follow(entry, log);
    }
    const token = await this.#token(entry, log, "APP_NOT_INSTALLED");
    // Only an agent stage reads a product authority.
    const proposal = isLight(job.stage)
      ? undefined
      : await this.#proposal(entry, log);
    let socket: JobSocket;
    try {
      socket = await this.#prepare(entry, token, log, proposal);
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
    const name = this.#container(entry.job.id);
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
    const oom = await recordedOomKill(this.#deps.podman, name, code, log);
    unlessStopped(entry);
    return this.#exited(entry.job, code, oom);
  }

  /** The outcome of the job's exited container, with the cause Core reported. */
  async #exited(job: HostJob, code: number, oomKilled?: boolean): Promise<Outcome> {
    const cause = await readReportedCause(this.#jobDir(job.id));
    return exitOutcome(code, job.stage, cause, oomKilled);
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
      if (code !== "APP_NOT_INSTALLED") {
        return this.#refused(entry, log, code);
      }
      unlessStopped(entry);
      log.line("Install the Nibfin App on the repository; the next event wakes it");
      await this.#ack(entry, noApp, log);
      throw new Stop();
    }
    unlessStopped(entry);
    entry.token = token;
    log.mask(token.token);
    log.line(`Got a job token for ${entry.job.repo} as ${token.bot.login}`);
    return token;
  }

  /**
   * What a Worker call the job cannot go on without came to: `JOB_NOT_YOURS` and
   * `HOST_NOT_ALLOWED` drop the job, `HOST_KEY_INVALID` stops the link and any other
   * code holds the job. A job stopped meanwhile ends as stopped, except that a
   * refused host key still counts.
   */
  async #refused(entry: Entry, log: JobLog, code: string | undefined): Promise<never> {
    if (code !== "HOST_KEY_INVALID") {
      unlessStopped(entry);
    }
    if (code === "JOB_NOT_YOURS" || code === "HOST_NOT_ALLOWED") {
      log.line("The Worker no longer runs this job on this host; nothing is reported");
      await this.#cleanUp(entry, log);
    } else if (code === "HOST_KEY_INVALID") {
      this.#forget(entry.job.id);
      this.#deps.onKeyRefused();
    } else {
      this.#hold(entry, code ?? "HOST_WORKER_UNREACHABLE", log);
    }
    throw new Stop();
  }

  /**
   * The Proposal of the job's project, if it has one. A job whose Proposal cannot be
   * read does not run, so that it never runs with another authority.
   */
  async #proposal(entry: Entry, log: JobLog): Promise<JobProposal | undefined> {
    let proposal: JobProposal | undefined;
    try {
      proposal = await this.#deps.worker.proposal(entry.job.id);
    } catch (error) {
      log.line(`No Proposal: ${describeFailure(error)}`);
      return this.#refused(entry, log, codeOf(error));
    }
    unlessStopped(entry);
    return proposal;
  }

  /**
   * Steps 3 to 6: directories, checkout, image, then the job socket and the container
   * start. Returns the open socket, which a verification stage's job does not have.
   */
  async #prepare(
    entry: Entry,
    token: JobToken,
    log: JobLog,
    proposal: JobProposal | undefined,
  ): Promise<JobSocket> {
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
    if (proposal !== undefined) {
      // Beside the checkout, not in it: the job reads it and cannot commit it.
      await mkdir(join(jobDir, "proposal"));
      await writeFile(join(jobDir, "proposal", proposalFile), proposal.markdown);
      const { project, version } = proposal;
      log.line(`Proposal: project ${project.id} version ${version}`);
    }
    if (this.#hosting) {
      // The source of a bind mount must exist.
      await mkdir(join(this.#dir, "tools"), { recursive: true });
    }
    unlessStopped(entry);
    if (provider !== undefined) {
      await cloneRepository(this.#deps.git, job.repo, token.token, jobDir, log);
      unlessStopped(entry);
    } else if (job.verifyStage !== undefined) {
      await fetchTarget(this.#deps.git, job, token.token, jobDir, log, () =>
        unlessStopped(entry));
      unlessStopped(entry);
    }
    const containerfile = await containerfileOf(job, this.#deps.git, jobDir, log);
    unlessStopped(entry);
    const podman = this.#deps.podman;
    // A wait before a retry, after which a stopped job does nothing more.
    const wait: Wait = async (seconds) => {
      await this.#deps.wait(seconds);
      unlessStopped(entry);
    };
    await pullImage(settings.image, {
      podman: podman.runner,
      env: podman.env,
      wait,
      log: (line) => log.line(line),
      stdout: log.sink,
      stderr: log.sink,
    });
    unlessStopped(entry);
    const ref = await podman.resolveImage(settings.image);
    unlessStopped(entry);
    log.line(`Nibfin image: ${ref}`);
    if (provider !== undefined) {
      await podman.pruneOthers(ref, settings.dir, (line) => log.line(line));
      unlessStopped(entry);
    }
    // A stop does not cut off a build, which other jobs may be waiting for.
    const { images, connection, now } = this.#deps;
    const project = containerfile === undefined
      ? undefined
      : await projectImageOf(
          images, job, { ref, containerfile, settings, connection, jobDir, log }, now,
          (time) => (entry.usageFrom = time));
    unlessStopped(entry);
    const socket = await this.#openSocket(entry, log);
    try {
      unlessStopped(entry);
      const args = runArgs(
        job, settings, jobDir, ref, provider?.model, connection, project,
        proposal?.version);
      const env: Record<string, string> = {};
      if (job.verifyStage === undefined) {
        env.NIBFIN_GITHUB_TOKEN = token.token;
        env.NIBFIN_GITHUB_BOT = token.bot.login;
        env.NIBFIN_JOB = JSON.stringify(job);
      }
      await startContainer(podman, this.#container(job.id), { args, env, wait, log });
      unlessStopped(entry);
    } catch (error) {
      await socket.close();
      throw error;
    }
    log.line(`Started the container ${this.#container(job.id)}`);
    return socket;
  }

  /**
   * Step 7: `pending` on the Issue with the failure's cause and the job id as the
   * run (R5.7, R4.59), written as the App bot. An Issue closed while a stage Job without
   * a reported cause ran gets nothing (R4.64). A failed report holds the job, unless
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
      const closed = await closedMeanwhile(client, issue, job, outcome, log);
      unlessStopped(entry);
      if (closed !== undefined) {
        entry.outcome = closed;
        entry.reported = true;
        return;
      }
      const wrote = await this.#deps.report(
        client, issue, job.stage, outcome.cause, jobReference(job.id), line,
      );
      log.line(wrote ? "Added pending to the Issue" : "Nibfin's stop stands as it is");
    } catch (error) {
      unlessStopped(entry);
      log.line(describeFailure(error));
      if (client === undefined || !(await issueDeleted(client, issue, log))) {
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
    await this.#deps.podman.remove(this.#container(id)).catch((error: unknown) => {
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
