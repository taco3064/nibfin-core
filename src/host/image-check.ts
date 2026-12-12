// Compares the file system of a project image with the official image's (Proposal
// R7.21). It runs in a container of the official image with both images mounted
// read-only, so nothing of the project image is ever executed. The project image's
// files are untrusted: no symlink in either root is followed outside that root.
import { createHash } from "node:crypto";
import { createReadStream, type Stats } from "node:fs";
import { lstat, open, readdir, readlink } from "node:fs/promises";
import { join, posix } from "node:path";
import {
  entrypointPath,
  fixedPaths,
  guardedCommands,
  jobMounts,
  mountedFiles,
  runtimeMounts,
} from "./official-layout.ts";

export interface ImageCheck {
  officialRoot: string;
  projectRoot: string;
  /** The `PATH` directories of each image, in order. */
  officialPath: readonly string[];
  projectPath: readonly string[];
  workdir: string;
}

/** As many links as Linux follows in one lookup. */
const maxLinks = 40;

async function statOf(path: string): Promise<Stats | undefined> {
  try {
    return await lstat(path);
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return undefined;
    }
    throw error;
  }
}

/** A path inside a root with its symlinks followed, and the links met on the way. */
interface Resolved {
  real: string;
  links: string[];
}

/**
 * Follows the symlinks of `path` as a process whose file system root is `root` would:
 * an absolute target starts at `root` again and `..` never leaves it.
 */
async function resolveIn(root: string, path: string): Promise<Resolved> {
  const parts = path.split("/");
  const done: string[] = [];
  const links: string[] = [];
  for (let part = parts.shift(); part !== undefined; part = parts.shift()) {
    if (part === "" || part === ".") {
      continue;
    }
    if (part === "..") {
      done.pop();
      continue;
    }
    const next = join(root, ...done, part);
    if ((await statOf(next))?.isSymbolicLink() !== true) {
      done.push(part);
      continue;
    }
    links.push(posix.join("/", ...done, part));
    if (links.length > maxLinks) {
      throw new Error(`too many symlinks at ${path}`);
    }
    const target = await readlink(next);
    if (target.startsWith("/")) {
      done.length = 0;
    }
    parts.unshift(...target.split("/"));
  }
  return { real: posix.join("/", ...done), links };
}

/** The file the first directory of `dirs` holding an entry `name` leads to. */
async function resolveCommand(
  root: string,
  dirs: readonly string[],
  name: string,
): Promise<Resolved | undefined> {
  for (const dir of dirs) {
    const parent = await resolveIn(root, dir);
    const entry = posix.join(parent.real, name);
    if ((await statOf(join(root, entry))) !== undefined) {
      const found = await resolveIn(root, entry);
      return { real: found.real, links: [...parent.links, ...found.links] };
    }
  }
  return undefined;
}

/** What is compared of one entry: not its contents, and no directory listing. */
async function describeEntry(root: string, path: string): Promise<string> {
  const full = join(root, path);
  const stat = await statOf(full);
  if (stat === undefined) {
    return "absent";
  }
  const type = stat.isSymbolicLink()
    ? `link to ${await readlink(full)}`
    : stat.isDirectory() ? "directory" : stat.isFile() ? "file" : "other";
  const mode = (stat.mode & 0o7777).toString(8);
  return `${type}, mode ${mode}, owner ${stat.uid}:${stat.gid}`;
}

async function digestOf(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk as Buffer);
  }
  return hash.digest("hex");
}

/** The interpreter and its argument of a script's `#!` line. */
async function shebangOf(path: string): Promise<string[] | undefined> {
  if ((await statOf(path))?.isFile() !== true) {
    return undefined;
  }
  const file = await open(path);
  try {
    const { buffer, bytesRead } = await file.read(Buffer.alloc(256), 0, 256, 0);
    const line = buffer.toString("utf8", 0, bytesRead).split("\n")[0];
    return line.startsWith("#!") ? line.slice(2).trim().split(/\s+/) : undefined;
  } finally {
    await file.close();
  }
}

class Comparison {
  readonly differences = new Map<string, string>();
  readonly #input: ImageCheck;

  constructor(input: ImageCheck) {
    this.#input = input;
  }

  differ(path: string, what: string): void {
    this.differences.set(path, `${path}: ${what}`);
  }

  /**
   * Whether the project's entry at `path`, which the official image lacks, is only an
   * empty mount target that building a `RUN` step left behind. Every job container
   * mounts its own file over it. Its mode depends on the OCI runtime, so none is
   * required exactly: only no special bit and no write by group or others.
   */
  async #isLeftMountTarget(path: string): Promise<boolean> {
    if (!(mountedFiles as readonly string[]).includes(path)) {
      return false;
    }
    const file = await lstat(join(this.#input.projectRoot, path));
    const parent = await lstat(join(this.#input.officialRoot, posix.dirname(path)));
    return file.isFile() && file.size === 0 && (file.mode & 0o7022) === 0 &&
      file.uid === parent.uid && file.gid === parent.gid;
  }

  /**
   * Whether `path` itself has the same type, mode, owner and link target in both, or
   * differs only by a mount target the build left.
   */
  async compareEntry(path: string): Promise<boolean> {
    const official = await describeEntry(this.#input.officialRoot, path);
    const project = await describeEntry(this.#input.projectRoot, path);
    const passes = official === project ||
      (official === "absent" && await this.#isLeftMountTarget(path));
    if (!passes) {
      this.differ(path, `official ${official}; project ${project}`);
    }
    return passes;
  }

  /**
   * Compares `path` and each of its ancestors, from the root down, without following
   * a symlink; whether all are the same.
   */
  async compareChain(path: string): Promise<boolean> {
    const parts = path.split("/").filter(Boolean);
    for (let length = 0; length <= parts.length; length += 1) {
      const prefix = posix.join("/", ...parts.slice(0, length));
      if (!(await this.compareEntry(prefix))) {
        return false;
      }
      const stat = await statOf(join(this.#input.officialRoot, prefix));
      if (stat?.isDirectory() !== true) {
        break;
      }
    }
    return true;
  }

  /** `compareChain` of `path` and of whatever its symlinks lead to officially. */
  async compareResolved(path: string): Promise<void> {
    const { real, links } = await resolveIn(this.#input.officialRoot, path);
    for (const one of [path, ...links, real]) {
      await this.compareChain(one);
    }
  }

  /** The contents of a file, or of every entry below a directory. */
  async compareContents(path: string): Promise<void> {
    const official = join(this.#input.officialRoot, path);
    const project = join(this.#input.projectRoot, path);
    const stat = await statOf(official);
    if (stat?.isFile() === true) {
      if ((await digestOf(official)) !== (await digestOf(project))) {
        this.differ(path, "the contents differ");
      }
    } else if (stat?.isDirectory() === true) {
      const names = new Set([...await readdir(official), ...await readdir(project)]);
      for (const name of [...names].sort()) {
        const child = posix.join(path, name);
        if (await this.compareEntry(child)) {
          await this.compareContents(child);
        }
      }
    }
  }
}

/** The differences that fail a project build, one line each; none when it passes. */
export async function checkImage(input: ImageCheck): Promise<string[]> {
  const { officialRoot, projectRoot, officialPath, projectPath, workdir } = input;
  const comparison = new Comparison(input);
  const hashed = new Set<string>([...fixedPaths, entrypointPath]);
  const commands = new Set<string>(guardedCommands);
  // A set grows while it is walked, so a command an `env` line names is checked too.
  for (const name of commands) {
    const official = await resolveCommand(officialRoot, officialPath, name);
    if (official === undefined ||
      (await statOf(join(officialRoot, official.real))) === undefined) {
      comparison.differ(name, "the official image has no such command on its PATH");
      continue;
    }
    const project = await resolveCommand(projectRoot, projectPath, name);
    if (project?.real !== official.real) {
      comparison.differ(name, `PATH leads to ${project?.real ?? "nothing"}, not ` +
        `the official ${official.real}`);
    }
    for (const path of [official.real, ...official.links]) {
      hashed.add(path);
    }
    const [interpreter, argument] =
      (await shebangOf(join(officialRoot, official.real))) ?? [];
    if (interpreter !== undefined) {
      const { real, links } = await resolveIn(officialRoot, interpreter);
      for (const path of [interpreter, ...links, real]) {
        hashed.add(path);
      }
      if (interpreter === "/usr/bin/env" && /^[^-/=][^/=]*$/.test(argument ?? "")) {
        commands.add(argument);
      }
    }
  }
  for (const path of hashed) {
    // A path through a symlink is compared up to that link; its target is in the set.
    if (await comparison.compareChain(path)) {
      const parent = await resolveIn(officialRoot, posix.dirname(path));
      if (parent.links.length === 0) {
        await comparison.compareContents(path);
      }
    }
  }
  const places = [...officialPath, ...Object.values(jobMounts), ...runtimeMounts];
  for (const path of [...places, workdir]) {
    await comparison.compareResolved(path);
  }
  return [...comparison.differences.values()];
}
