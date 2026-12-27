// The Podman calls nibfin-host makes through the image's podman-remote client, which
// reaches the user's rootless Podman service at `CONTAINER_HOST`. Job containers are
// named after their job and labelled, so a restarted or reconnected host finds them
// again instead of starting a second one.
import { createHash } from "node:crypto";
import type { ByteSink } from "../agent/process.ts";
import { childEnvironment } from "../agent/environment.ts";
import { PodmanExit, type RunPodman } from "./pull-image.ts";
import { redactToken } from "../stages/git.ts";
import { HostError } from "./errors.ts";
import { type HostJob, isLight, isStage, parseJob } from "./job.ts";
import { type HostSettings, readSettings } from "./settings.ts";

/** The prefix of every label nibfin-host puts on its job containers. */
export const labelPrefix = "io.github.taco3064.nibfin";

/** The settings that tell one host's job containers from another's. */
type HostIdentity = Pick<HostSettings, "user" | "instance">;

/**
 * The one label that marks a host's job containers, as `key=value`. A named instance's
 * containers carry `instance` instead of `user`, so a reader that filters by `user`
 * alone never selects them. The user id is all digits, so the first `.` ends it.
 * The containers of a named connection carry `connection` instead of either, so no
 * filter of the host or of another connection selects them; an id holds no `/`.
 */
export function hostLabel(
  { user, instance }: HostIdentity,
  connection?: string,
): string {
  if (connection !== undefined) {
    const host = instance === undefined ? `${user}` : `${user}.${instance}`;
    return `${labelPrefix}.connection=${host}/${connection}`;
  }
  return instance === undefined
    ? `${labelPrefix}.user=${user}`
    : `${labelPrefix}.instance=${user}.${instance}`;
}

/**
 * The name of the job `id`'s container: `nibfin-job-<id>`. A named connection's names
 * also hold a digest of its label, so a job id its Worker sends, whoever's it is, never
 * names a container of the host's own or of another connection (Proposal R5.100).
 */
export function containerName(
  id: string,
  host: HostIdentity,
  connection?: string,
): string {
  if (connection === undefined) {
    return `nibfin-job-${id}`;
  }
  const label = hostLabel(host, connection);
  const scope = createHash("sha256").update(label).digest("hex").slice(0, 16);
  return `nibfin-job-${scope}-${id}`;
}

/** A job container's state: never started, running, or exited with its code. */
export interface ContainerState {
  running: boolean;
  exitCode: number;
  /** Whether Podman recorded an OOM kill; absent when it gave neither true nor false. */
  oomKilled?: boolean;
  /** Set for a container that never started, such as one a failed start left. */
  unstarted?: true;
}

/** Whether Podman's status is one of a container that has not started yet. */
function isUnstarted(status: unknown): boolean {
  return status === "created" || status === "initialized";
}

/** The kind of work a job's usage record counts; light jobs have none (R5.101). */
export type JobKind = "agent" | "verification";

/** The kind of `job`, or `undefined` for a light job. */
export function kindOf(
  job: Pick<HostJob, "stage" | "provider" | "verifyStage">,
): JobKind | undefined {
  if (job.verifyStage !== undefined) {
    return "verification";
  }
  return !isLight(job.stage) && job.provider !== undefined ? "agent" : undefined;
}

/** When a container ran and the kind of its job, as far as Podman can tell. */
export interface ContainerRun {
  startedAt?: number;
  finishedAt?: number;
  kind?: JobKind;
}

/** A Podman time; the zero time of a container that never got there is none. */
function timeOf(value: unknown): number | undefined {
  const time = typeof value === "string" ? Date.parse(value) : NaN;
  return time > 0 ? time : undefined;
}

/** The kind of the job a container's labels name. */
function labelledKind(
  labels: Record<string, string> | null | undefined,
): JobKind | undefined {
  if (labels?.[`${labelPrefix}.verify-stage`] !== undefined) {
    return "verification";
  }
  const stage = labels?.[`${labelPrefix}.stage`];
  const provider = labels?.[`${labelPrefix}.provider`];
  return isStage(stage) ? kindOf({ stage, provider }) : undefined;
}

export interface Captured {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

function textSink(chunks: string[], also?: ByteSink): ByteSink {
  return {
    write: (chunk) => {
      chunks.push(Buffer.from(chunk).toString("utf8"));
      return also?.write(chunk);
    },
  };
}

interface CaptureOptions {
  extra?: Record<string, string>;
  stdout?: ByteSink;
  stderr?: ByteSink;
}

export class Podman {
  readonly #run: RunPodman;
  readonly #env: NodeJS.ProcessEnv;

  /** `parent` gives the allowlisted variables and `CONTAINER_HOST`, nothing else. */
  constructor(run: RunPodman, parent: NodeJS.ProcessEnv) {
    this.#run = run;
    const { CONTAINER_HOST: host } = parent;
    const extra: Record<string, string> =
      host === undefined ? {} : { CONTAINER_HOST: host };
    this.#env = childEnvironment(parent, extra);
  }

  /** The environment every podman call runs with. */
  get env(): NodeJS.ProcessEnv {
    return this.#env;
  }

  /** The podman runner, for `pullImage`. */
  get runner(): RunPodman {
    return this.#run;
  }

  /**
   * One podman call with its output captured. `extra` is added to this one child's
   * environment only; `stderr` and `stdout`, when given, also get the output.
   */
  async capture(
    args: readonly string[],
    options: CaptureOptions = {},
  ): Promise<Captured> {
    const out: string[] = [];
    const err: string[] = [];
    const status = await this.#run({
      args,
      env: { ...this.#env, ...options.extra },
      stdout: textSink(out, options.stdout),
      stderr: textSink(err, options.stderr),
    });
    return { exitCode: status.exitCode, stdout: out.join(""), stderr: err.join("") };
  }

  /** `capture` that fails with `HOST_PODMAN_FAILED` unless podman exits 0. */
  async required(args: readonly string[], stderr?: ByteSink): Promise<string> {
    const result = await this.capture(args, { stderr });
    if (result.exitCode !== 0) {
      throw podmanFailed(args, result);
    }
    return result.stdout;
  }

  /** The container `name`'s state, or `undefined` when there is none. */
  async state(name: string): Promise<ContainerState | undefined> {
    const exists = await this.capture(["container", "exists", name]);
    if (exists.exitCode === 1) {
      return undefined;
    }
    if (exists.exitCode !== 0) {
      throw podmanFailed(["container", "exists"], exists);
    }
    const out = await this.required([
      "container",
      "inspect",
      "--format",
      "{{.State.Running}} {{.State.ExitCode}} {{.State.OOMKilled}} {{.State.Status}}",
      name,
    ]);
    const fields = out.trim().split(" ");
    const [running, code, oom] = fields;
    const state: ContainerState = { running: running === "true", exitCode: Number(code) };
    if (oom === "true" || oom === "false") {
      state.oomKilled = oom === "true";
    }
    // Read from the end: a missing OOM value prints as two words. A status that says
    // nothing counts as started, so that no job is run twice.
    if (isUnstarted(fields.at(-1))) {
      state.unstarted = true;
    }
    return state;
  }

  /**
   * The times and job kind of the container `name`, or `undefined` when there is none,
   * it never started or Podman does not say.
   */
  async ran(name: string): Promise<ContainerRun | undefined> {
    try {
      const out = await this.required(["container", "inspect", name]);
      const [{ State: state, Config: config }] = JSON.parse(out) as [{
        State?: { Status?: unknown; StartedAt?: unknown; FinishedAt?: unknown };
        Config?: { Labels?: Record<string, string> | null };
      }];
      // Nothing ran, so the container has no time of its own to record.
      if (isUnstarted(state?.Status)) {
        return undefined;
      }
      // A job that built its image counts from the build's start (R5.101).
      const times = [
        timeOf(config?.Labels?.[`${labelPrefix}.build-started`]),
        timeOf(state?.StartedAt),
      ].filter((time) => time !== undefined);
      return {
        startedAt: times.length === 0 ? undefined : Math.min(...times),
        finishedAt: timeOf(state?.FinishedAt),
        kind: labelledKind(config?.Labels),
      };
    } catch {
      return undefined;
    }
  }

  /** Streams the container's output into `sink` until it exits. */
  async follow(name: string, sink: ByteSink): Promise<void> {
    const options = { stdout: sink, stderr: sink };
    const { exitCode } = await this.capture(["logs", "--follow", name], options);
    if (exitCode !== 0) {
      sink.write(`podman logs ended with exit code ${exitCode}\n`);
    }
  }

  /** Waits for the container to exit and returns its exit code. */
  async wait(name: string): Promise<number> {
    const out = await this.required(["wait", name]);
    const code = Number(out.trim());
    if (!Number.isInteger(code)) {
      throw new HostError("HOST_PODMAN_FAILED", `podman wait ${name} gave no exit code`);
    }
    return code;
  }

  /** Removes the container, running or not; a container already gone is fine. */
  async remove(name: string): Promise<void> {
    await this.required(["rm", "--force", "--ignore", name]);
  }

  /**
   * Removes a container that is not running; Podman refuses a running one, so a start
   * that succeeded meanwhile is not undone. A container already gone is fine.
   */
  async removeUnstarted(name: string): Promise<void> {
    await this.required(["rm", "--ignore", name]);
  }

  /**
   * `image` as `repository@digest`: a digest reference stays; a tag is resolved with
   * `podman image inspect` after the pull, as the own-channel template does.
   */
  async resolveImage(image: string): Promise<string> {
    if (image.includes("@")) {
      return image;
    }
    const digest = (
      await this.required(["image", "inspect", "--format", "{{.Digest}}", image])
    ).trim();
    return `${repositoryOf(image)}@${digest}`;
  }

  /**
   * Removes the project images built on another official image than `ref`, then the
   * other images of `ref`'s repository, which can go once no project image is based
   * on them, then prunes dangling images. A refusal is logged and kept.
   *
   * The image that `settings.json` in `dir` names now is kept too: an upgrade writes
   * the pulled image there before it restarts the host. When that file or image cannot
   * be read, no official image is removed and nothing is pruned, as the image to keep
   * is unknown.
   */
  async pruneOthers(
    ref: string,
    dir: string,
    log: (line: string) => void,
  ): Promise<void> {
    const repository = repositoryOf(ref);
    try {
      await this.#pruneStaleProjects(ref.split("@")[1], log);
      const id = await this.#imageId(ref);
      const list = await this.required(["images", "--format", "{{.ID}} {{.Repository}}"]);
      // Read after the list: an image pulled since then is not in it.
      const next = await this.#nextImageId((await readSettings(dir)).image, ref);
      const kept = next === undefined ? [id] : [id, next];
      const others = new Set(
        list
          .split("\n")
          .map((line) => line.trim().split(" "))
          // The list prints short ids.
          .filter(([other, repo]) =>
            repo === repository && !kept.some((one) => one.startsWith(other)))
          .map(([other]) => other),
      );
      for (const other of others) {
        const removed = await this.capture(["image", "rm", other]);
        if (removed.exitCode !== 0) {
          log(`Kept image ${other}: podman refused to remove it`);
        }
      }
      await this.required(["image", "prune", "--force"]);
    } catch (error) {
      log(`Kept older images: ${(error as Error).message}`);
    }
  }

  async #imageId(image: string): Promise<string> {
    const format = ["--format", "{{.Id}}"];
    const out = await this.required(["image", "inspect", ...format, image]);
    return out.trim().replace(/^sha256:/, "");
  }

  /**
   * The id of the image `name` besides the running `ref`, or `undefined` when there is
   * none to keep: `name` is `ref`, or the image is not here. Nothing is pulled.
   */
  async #nextImageId(name: string, ref: string): Promise<string | undefined> {
    if (name === ref) {
      return undefined;
    }
    const args = ["image", "exists", name];
    const exists = await this.capture(args);
    if (exists.exitCode === 1) {
      return undefined;
    }
    if (exists.exitCode !== 0) {
      throw podmanFailed(args, exists);
    }
    return this.#imageId(name);
  }

  async #pruneStaleProjects(
    base: string,
    log: (line: string) => void,
  ): Promise<void> {
    const label = `${labelPrefix}.project-base`;
    const out = await this.required(
      ["images", "--filter", `label=${label}`, "--format", "json"]);
    const list = JSON.parse(out.trim() || "[]") as Array<{
      Id: string;
      Labels?: Record<string, string> | null;
    }>;
    const stale = new Set(
      list.filter(({ Labels }) => Labels?.[label] !== base).map(({ Id }) => Id));
    for (const id of stale) {
      const removed = await this.capture(["image", "rm", id]);
      if (removed.exitCode !== 0) {
        log(`Kept image ${id}: podman refused to remove it`);
      }
    }
  }

  /** Starts a detached container; `extra` holds the values `--env NAME` reads. */
  async start(
    args: readonly string[],
    extra: Record<string, string>,
    stderr: ByteSink,
  ): Promise<void> {
    const result = await this.capture(["run", "--detach", ...args], { extra, stderr });
    if (result.exitCode !== 0) {
      // This child's environment holds the job's token, so its error output is masked
      // before it becomes the error that the Issue's `pending` comment quotes.
      const token = extra.NIBFIN_GITHUB_TOKEN;
      const stderr =
        token === undefined ? result.stderr : redactToken(result.stderr, token);
      const exit = new PodmanExit({ exitCode: result.exitCode, signal: null }, stderr);
      throw new HostError(
        "HOST_CONTAINER_START_FAILED",
        `The job container did not start (podman run ${exit.message})`,
        exit,
      );
    }
  }

  /**
   * The jobs of the running and exited containers of this host, or of its named
   * `connection` (selected by `hostLabel`), rebuilt from their labels; a container whose
   * labels are not a valid job, or that are in another state, is left alone.
   */
  async startedJobs(host: HostIdentity, connection?: string): Promise<HostJob[]> {
    const out = await this.required([
      "ps",
      "--all",
      "--filter",
      `label=${hostLabel(host, connection)}`,
      "--filter",
      "status=exited",
      "--filter",
      "status=running",
      "--format",
      "json",
    ]);
    const list = JSON.parse(out.trim() === "" ? "[]" : out) as Array<{
      Labels?: Record<string, string> | null;
    }>;
    const jobs: HostJob[] = [];
    for (const { Labels: labels } of list) {
      const label = (name: string) => labels?.[`${labelPrefix}.${name}`];
      const issue = label("issue");
      const stage = label("verify-stage");
      const target = label("verify-target");
      try {
        jobs.push(parseJob({
          id: label("job"),
          repo: label("repo"),
          ...(issue === undefined ? { sha: label("sha") } : { issue: Number(issue) }),
          stage: label("stage"),
          provider: label("provider"),
          ...(stage === undefined ? {} : { verifyStage: { stage, target } }),
          writers: [],
          unconditional: false,
        }));
      } catch {
        // Not a job container this host can finish: left alone.
      }
    }
    return jobs;
  }
}

/** `HOST_PODMAN_FAILED` for a podman call that exited without success. */
function podmanFailed(args: readonly string[], result: Captured): HostError {
  const exit = new PodmanExit({ exitCode: result.exitCode, signal: null }, result.stderr);
  return new HostError(
    "HOST_PODMAN_FAILED",
    `podman ${args.slice(0, 2).join(" ")} failed: ${exit.message}`,
    exit,
  );
}

/** The repository part of an image reference, without its tag or digest. */
export function repositoryOf(image: string): string {
  const name = image.split("@")[0];
  const slash = name.lastIndexOf("/");
  const colon = name.lastIndexOf(":");
  return colon > slash ? name.slice(0, colon) : name;
}
