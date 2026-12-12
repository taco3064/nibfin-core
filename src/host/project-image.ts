// The project image of a repository (Proposal R7.19, R7.21, R7.22): its Containerfile
// built on the official image the host runs, checked against that image and cached
// until either of the two changes. One host builds one image at a time, so that what
// a failed build leaves behind can be told apart and removed.
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ByteSink } from "../agent/process.ts";
import { StageError } from "../stages/errors.ts";
import { type Containerfile, containerfilePath } from "./containerfile.ts";
import type { HostJob } from "./job.ts";
import type { JobLog } from "./job-log.ts";
import type { After } from "./link.ts";
import { officialEntrypoint, projectVariables } from "./official-layout.ts";
import { containerName, hostLabel, labelPrefix, type Podman } from "./podman.ts";
import { sliceArgs, verifyBuildCpuShares } from "./run-args.ts";
import { type HostSettings, isHosting } from "./settings.ts";

/** The longest a build and its check may take (R7.19). */
export const buildLimitMs = 30 * 60 * 1000;

const logLines = 50;
const logChars = 8000;

export interface ImageInput {
  /** The official image as `repository@digest`. */
  ref: string;
  containerfile: Containerfile;
  settings: HostSettings;
  connection?: string;
  jobDir: string;
  log: JobLog;
  /** The job waits for a build it does not run. */
  onWait: () => void;
  /** The job's own build starts at this time. */
  onBuild: (startedAt: number) => void;
}

export interface ProjectImage {
  /** The image id. */
  ref: string;
  name: string;
  /** The official image's working directory. */
  workdir: string;
  built: "built" | "reused" | "built by another job";
  /** Only for the job that ran the build. */
  buildStartedAt?: number;
}

/** What is read of `podman image inspect`. */
interface Inspected {
  Id: string;
  Labels?: Record<string, string> | null;
  Config?: {
    Env?: string[] | null;
    Entrypoint?: string[] | null;
    WorkingDir?: string;
    Labels?: Record<string, string> | null;
  };
}

/** The names and labels of one repository's image. */
interface Target {
  repo: string;
  repository: string;
  name: string;
  candidate: string;
  labels: Record<string, string>;
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

function targetOf(job: HostJob, input: ImageInput): Target {
  const { ref, containerfile: { blob }, settings, connection } = input;
  const repo = job.repo.toLowerCase();
  const base = ref.split("@")[1];
  // The station owner's connections share one image of a repository, under the default
  // connection's label; each hosting connection has its own (R5.100).
  const host = hostLabel(
    settings, isHosting(settings, connection) ? connection : undefined);
  const repository = `localhost/nibfin-project-${sha256(host).slice(0, 16)}`;
  const tag = sha256(`${repo}\n${base}\n${blob}`).slice(0, 32);
  const [hostKey, hostValue] = host.split(/=(.*)/);
  return {
    repo,
    repository,
    name: `${repository}:${tag}`,
    candidate: `${repository}:candidate-${tag}`,
    labels: {
      [`${labelPrefix}.project-repo`]: repo,
      [`${labelPrefix}.project-base`]: base,
      [`${labelPrefix}.project-containerfile`]: blob,
      [hostKey]: hostValue,
    },
  };
}

const labelsOf = (image: Inspected) => image.Config?.Labels ?? image.Labels ?? {};

function envOf(image: Inspected): Map<string, string> {
  return new Map((image.Config?.Env ?? []).map((entry) => {
    const [name, value = ""] = entry.split(/=(.*)/s);
    return [name, value];
  }));
}

const pathOf = (image: Inspected) => envOf(image).get("PATH") ?? "";
const workdirOf = (image: Inspected) => image.Config?.WorkingDir || "/";

/** Where the images' configurations differ in a way a project may not (R7.21). */
function configProblems(
  official: Inspected,
  project: Inspected,
  target: Target,
): string[] {
  const problems: string[] = [];
  const entrypoint = (image: Inspected) => JSON.stringify(image.Config?.Entrypoint);
  if (entrypoint(official) !== JSON.stringify(officialEntrypoint)) {
    problems.push("official entrypoint is not the expected layout");
  }
  if (entrypoint(project) !== entrypoint(official)) {
    problems.push("the entrypoint differs");
  }
  if (project.Config?.WorkingDir !== official.Config?.WorkingDir) {
    problems.push("the working directory differs");
  }
  const [before, after] = [envOf(official), envOf(project)];
  const allowed: readonly string[] = projectVariables;
  for (const name of new Set([...before.keys(), ...after.keys()])) {
    if (!allowed.includes(name) && before.get(name) !== after.get(name)) {
      problems.push(`the environment variable ${name} differs`);
    }
  }
  const [path, extended] = [pathOf(official), pathOf(project)];
  const appended = extended.startsWith(`${path}:`) &&
    extended.slice(path.length + 1).split(":").every((dir) => dir.startsWith("/"));
  if (extended !== path && !appended) {
    problems.push("PATH is not the official one with directories appended");
  }
  const own = Object.entries(labelsOf(project))
    .filter(([key]) => key.toLowerCase().startsWith(labelPrefix));
  if (own.length !== Object.keys(target.labels).length ||
    own.some(([key, value]) => target.labels[key] !== value)) {
    problems.push("the Nibfin labels differ");
  }
  return problems;
}

/** The steps of a project image build, in order. */
type BuildStep =
  | "preparation"
  | "holder"
  | "build"
  | "comparison"
  | "image-check"
  | "naming";

/** The end of the build output, for the failure's message. */
class Tail implements ByteSink {
  #text = "";

  write(chunk: Uint8Array | string): void {
    this.#text = (this.#text + Buffer.from(chunk).toString("utf8"))
      .slice(-logChars * 2);
  }

  end(): string {
    const lines = this.#text.replace(/\n$/, "").split("\n");
    return lines.slice(-logLines).join("\n").slice(-logChars);
  }
}

export class ProjectImages {
  readonly #podman: Podman;
  readonly #now: () => number;
  readonly #after: After;
  /** The lookups and builds under way, by image name. */
  readonly #flights = new Map<string, Promise<ProjectImage>>();
  #queue: Promise<void> = Promise.resolve();
  /** The builds running or queued. */
  #builds = 0;

  constructor(deps: { podman: Podman; now: () => number; after: After }) {
    this.#podman = deps.podman;
    this.#now = deps.now;
    this.#after = deps.after;
  }

  /** The cached image, or one this call or another job's builds now. */
  async imageFor(job: HostJob, input: ImageInput): Promise<ProjectImage> {
    const target = targetOf(job, input);
    const under = this.#flights.get(target.name);
    if (under !== undefined) {
      input.log.line(`Waiting for another job's build of ${target.name}`);
      input.onWait();
      const image = await under;
      const built = image.built === "reused" ? image.built : "built by another job";
      return { ...image, built, buildStartedAt: undefined };
    }
    const flight = this.#produce(job, input, target)
      .finally(() => this.#flights.delete(target.name));
    this.#flights.set(target.name, flight);
    return flight;
  }

  async #produce(
    job: HostJob,
    input: ImageInput,
    target: Target,
  ): Promise<ProjectImage> {
    const official = await this.#inspect(input.ref);
    const workdir = workdirOf(official);
    const found = { name: target.name, workdir };
    const exists = await this.#podman.capture(["image", "exists", target.name]);
    if (exists.exitCode === 0) {
      const cached = await this.#inspect(target.name);
      const labels = labelsOf(cached);
      if (Object.entries(target.labels).every(([key, value]) => labels[key] === value)) {
        return { ...found, ref: cached.Id, built: "reused" };
      }
    }
    return this.#locked(input, async () => {
      const buildStartedAt = this.#now();
      input.onBuild(buildStartedAt);
      const ref = await this.#build(job, input, target, official);
      await this.#removeOlder(ref, target, input.log);
      return { ...found, ref, built: "built", buildStartedAt };
    });
  }

  /** Runs `work` once every build queued before it has ended. */
  async #locked<T>(input: ImageInput, work: () => Promise<T>): Promise<T> {
    const ahead = this.#builds;
    this.#builds += 1;
    if (ahead > 0) {
      input.log.line(`Waiting for the host's build lock (${ahead} builds ahead)`);
      input.onWait();
    }
    const previous = this.#queue;
    let release!: () => void;
    this.#queue = new Promise((resolve) => (release = resolve));
    await previous;
    try {
      return await work();
    } finally {
      this.#builds -= 1;
      release();
    }
  }

  async #inspect(image: string): Promise<Inspected> {
    const out = await this.#podman.required(["image", "inspect", image]);
    return (JSON.parse(out) as [Inspected])[0];
  }

  /** Builds and checks the candidate and gives it its name; returns its id. */
  async #build(
    job: HostJob,
    input: ImageInput,
    target: Target,
    official: Inspected,
  ): Promise<string> {
    const { log, settings, connection } = input;
    // Each step has a tail of its own, so that the failure shows the output of the step
    // that failed and not of the steps before it.
    const tails = new Map<BuildStep, Tail>();
    let current: BuildStep = "preparation";
    const tailOf = (which: BuildStep) => {
      let found = tails.get(which);
      if (found === undefined) {
        found = new Tail();
        tails.set(which, found);
      }
      return found;
    };
    const output: ByteSink = {
      write: (chunk) => {
        tailOf(current).write(chunk);
        return log.sink.write(chunk);
      },
    };
    const deadline = new AbortController();
    const cancel = this.#after(buildLimitMs, () => deadline.abort());
    const named = (role: string) => containerName(job.id, settings, connection)
      .replace("nibfin-job-", `nibfin-${role}-`);
    const check = named("check");
    // With a resource slice, one container stays in it for the whole build. Without a
    // member systemd may not have the slice, and Podman would then create the build's
    // cgroup itself, outside the budget.
    const holder = settings.cgroup === undefined ? undefined : named("slice");
    // A verification stage's build and its check yield the CPU to agent jobs (R5.95).
    const shares = settings.containerLimits && job.verifyStage !== undefined
      ? ["--cpu-shares", String(verifyBuildCpuShares)]
      : [];
    let before: Set<string> | undefined;
    /** Runs one podman step of the build within its deadline. */
    const step = async (what: string, args: string[]) => {
      const { signal } = deadline;
      const { env, runner } = this.#podman;
      const status = signal.aborted
        ? undefined
        : await runner({ args, env, stdout: output, stderr: output, signal });
      if (signal.aborted) {
        throw new Error("timed out after 30 minutes");
      }
      if (status!.exitCode !== 0) {
        throw new Error(`${what} exit code ${status!.exitCode}`);
      }
    };
    try {
      current = "preparation";
      await this.#podman.required(["image", "rm", "--ignore", target.candidate]);
      before = new Set(await this.#externalContainers());
      const context = join(input.jobDir, "build");
      await mkdir(context, { recursive: true });
      const file = join(context, "Containerfile");
      await writeFile(file, input.containerfile.text);
      if (holder !== undefined) {
        current = "holder";
        // A build of this job that a crash cut off may have left one behind.
        await this.#podman.remove(holder);
        await step("starting the container that keeps the resource slice active", [
          "run", "-d", "--rm", "--name", holder, "--network", "none",
          ...sliceArgs(settings), input.ref,
          "node", "-e", `setTimeout(() => {}, ${buildLimitMs})`,
        ]);
      }
      // The build's processes cannot share a cgroup that has children, and the slice has
      // one (the holder's scope), so each build gets a leaf cgroup of its own below the
      // slice. Builds go through Podman's API, which gives the OCI runtime no
      // systemd-cgroup flag, so the runtime takes the value as a cgroupfs path. A value
      // without a leading `/` (such as `slice:prefix:name`) lands at the cgroup root,
      // which a rootless user cannot write.
      current = "build";
      const parent = settings.cgroup === undefined
        ? []
        : ["--cgroup-parent", `${settings.cgroup.path}/nibfin-build-` +
          containerName(job.id, settings, connection).replace("nibfin-job-", "")];
      await step("podman build", [
        "build", "--from", input.ref, "--pull=never", "-f", file,
        "--tag", target.candidate,
        ...Object.entries(target.labels)
          .flatMap(([key, value]) => ["--label", `${key}=${value}`]),
        ...parent,
        ...shares,
        // No layer cache is shared with or between customers.
        ...(isHosting(settings, connection) ? ["--no-cache", "--layers=false"] : []),
        context,
      ]);
      const candidate = await this.#inspect(target.candidate);
      current = "comparison";
      const problems = configProblems(official, candidate, target);
      if (problems.length > 0) {
        tailOf(current).write(problems.join("\n"));
        throw new Error(`the image differs from the official one: ` +
          problems.join("; "));
      }
      current = "image-check";
      await this.#podman.remove(check);
      await step("the comparison with the official image: nibfin image-check", [
        "run", "--rm", "--name", check, "--network", "none", "--user", "0",
        "--mount", `type=image,source=${input.ref},destination=/official`,
        "--mount", `type=image,source=${candidate.Id},destination=/project`,
        ...sliceArgs(settings), ...shares, input.ref, "nibfin", "image-check",
        "--official", "/official", "--root", "/project",
        "--official-path", pathOf(official),
        "--project-path", pathOf(candidate),
        "--workdir", workdirOf(official),
      ]);
      current = "naming";
      await this.#podman.required(["tag", target.candidate, target.name]);
      await this.#podman.required(["untag", target.candidate, target.candidate]);
      cancel();
      if (holder !== undefined) {
        await this.#removeLeft(holder, log);
      }
      return candidate.Id;
    } catch (error) {
      cancel();
      const containers = holder === undefined ? [check] : [check, holder];
      await this.#cleanUp(containers, target, before, log);
      const cause = (error as Error).message;
      const failed = tailOf(current);
      if (failed.end() === "") {
        failed.write(cause);
      }
      throw new StageError(
        "STAGE_IMAGE_BUILD_FAILED",
        `Building the image of ${containerfilePath} (blob ${input.containerfile.blob}) ` +
          `failed at step ${current}: ${cause}\n${failed.end()}`,
        error,
      );
    }
  }

  /**
   * The containers Podman does not manage itself, such as a build's. The first list
   * is read first, so that a container created in between is not taken for one.
   */
  async #externalContainers(): Promise<string[]> {
    const ids = async (...flags: string[]) => {
      const out = await this.#podman.required(
        ["ps", "--all", ...flags, "--format", "json"]);
      const list = JSON.parse(out.trim() || "[]") as Array<{ Id: string }>;
      return list.map(({ Id }) => Id);
    };
    const all = await ids("--external");
    const own = new Set(await ids());
    return all.filter((id) => !own.has(id));
  }

  /** Removes a container of the build; one that cannot be removed is logged. */
  async #removeLeft(name: string, log: JobLog): Promise<void> {
    try {
      await this.#podman.remove(name);
    } catch (error) {
      log.line(`Left over from the build: ${(error as Error).message}`);
    }
  }

  /** Removes what a failed build left; what cannot be removed is logged. */
  async #cleanUp(
    containers: readonly string[],
    target: Target,
    before: ReadonlySet<string> | undefined,
    log: JobLog,
  ): Promise<void> {
    const attempt = async (work: () => Promise<unknown>) => {
      try {
        await work();
      } catch (error) {
        log.line(`Left over from the build: ${(error as Error).message}`);
      }
    };
    for (const name of containers) {
      await this.#removeLeft(name, log);
    }
    if (before !== undefined) {
      const left = async () =>
        (await this.#externalContainers()).filter((id) => !before.has(id));
      await attempt(async () => {
        for (const id of await left()) {
          await attempt(() => this.#podman.required(["rm", "--force", id]));
        }
        for (const id of await left()) {
          log.line(`Left over from the build: container ${id}`);
        }
      });
    }
    await attempt(() =>
      this.#podman.required(["image", "rm", "--ignore", target.candidate]));
  }

  /** Only the latest image of a repository is kept (R7.19). */
  async #removeOlder(ref: string, target: Target, log: JobLog): Promise<void> {
    const id = ref.replace(/^sha256:/, "");
    try {
      const list = await this.#podman.required([
        "images", "--filter", `label=${labelPrefix}.project-repo=${target.repo}`,
        "--format", "{{.ID}} {{.Repository}}",
      ]);
      const older = new Set(
        list
          .split("\n")
          .map((line) => line.trim().split(" "))
          .filter(([other, repository]) =>
            repository === target.repository && !id.startsWith(other))
          .map(([other]) => other),
      );
      for (const other of older) {
        const removed = await this.#podman.capture(["image", "rm", other]);
        if (removed.exitCode !== 0) {
          log.line(`Kept project image ${other}: podman refused to remove it`);
        }
      }
    } catch (error) {
      log.line(`Kept older project images: ${(error as Error).message}`);
    }
  }
}
