import { lstat, readdir, rm, rmdir } from "node:fs/promises";
import { join } from "node:path";
import { childEnvironment } from "../agent/index.ts";
import { runCaptured } from "../agent/process.ts";
import { StageError } from "./errors.ts";

/**
 * The committed head and every worktree entry Git reports: changes, untracked files
 * and ignored files (`.gitignore` and `info/exclude`), each file listed on its own.
 */
export interface WorkspaceState {
  head: string;
  /**
   * Records of `git status --porcelain --ignored --untracked-files=all -z` as
   * `XY path`, paths unquoted; a rename or copy reads `XY new <- old`.
   */
  entries: string[];
}

const ignoredPrefix = "!! ";

async function git(workspace: string, args: readonly string[]): Promise<string> {
  const { status, stdout, stderr } = await runCaptured({
    command: { command: "git", args: [] },
    args,
    cwd: workspace,
    env: childEnvironment(process.env, {}),
  });
  if (status.exitCode !== 0) {
    const message = `NIBFIN_WORKSPACE is not a usable Git checkout: ${stderr.trim()}`;
    throw new StageError("STAGE_INPUT_INVALID", message);
  }
  return stdout;
}

export async function readWorkspaceState(workspace: string): Promise<WorkspaceState> {
  const head = (await git(workspace, ["rev-parse", "--verify", "HEAD"])).trim();
  const status = await git(workspace, [
    "status",
    "--porcelain",
    "--ignored",
    "--untracked-files=all",
    "-z",
  ]);
  return { head, entries: parseStatus(status) };
}

/** The NUL-terminated records; a rename or copy is followed by its origin path. */
function parseStatus(status: string): string[] {
  const fields = status.split("\0").values();
  const entries: string[] = [];
  for (const field of fields) {
    if (field !== "") {
      const renamed = /[RC]/.test(field.slice(0, 2));
      entries.push(renamed ? `${field} <- ${fields.next().value}` : field);
    }
  }
  return entries;
}

/**
 * Every directory under the workspace root, the root's `.git` excluded, as paths
 * relative to the root with `/` separators. Symbolic links are not followed.
 */
export async function readDirectories(workspace: string): Promise<Set<string>> {
  const found = new Set<string>();
  const walk = async (prefix: string): Promise<void> => {
    const options = { withFileTypes: true } as const;
    for (const entry of await readdir(join(workspace, prefix), options)) {
      const path = `${prefix}${entry.name}`;
      if (entry.isDirectory() && path !== ".git") {
        found.add(path);
        await walk(`${path}/`);
      }
    }
  };
  await walk("");
  return found;
}

/** The ignored entries `after` lists and `before` does not. */
export function addedIgnored(before: WorkspaceState, after: WorkspaceState): string[] {
  const known = new Set(before.entries);
  return after.entries.filter(
    (entry) => entry.startsWith(ignoredPrefix) && !known.has(entry),
  );
}

/** An entry's path; Git ends a directory entry (a nested repository) with `/`. */
function entryPath(entry: string): string {
  return entry.slice(ignoredPrefix.length).replace(/\/$/, "");
}

/** The directories above a relative path, outermost first. */
function parentsOf(path: string): string[] {
  const parts = path.split("/");
  return parts.slice(1).map((_, index) => parts.slice(0, index + 1).join("/"));
}

/** Whether every parent of `path` is a directory itself, not a link or a file. */
async function hasRealParents(workspace: string, path: string): Promise<boolean> {
  for (const parent of parentsOf(path)) {
    try {
      if (!(await lstat(join(workspace, parent))).isDirectory()) {
        return false;
      }
    } catch {
      return false;
    }
  }
  return true;
}

/** Removes the now empty directories above `path`, up to the first one in `keep`. */
async function removeEmptyParents(
  workspace: string,
  path: string,
  keep: ReadonlySet<string>,
): Promise<void> {
  for (const parent of parentsOf(path).reverse()) {
    if (keep.has(parent)) {
      return;
    }
    try {
      await rmdir(join(workspace, parent));
    } catch {
      // Not empty, or already removed for another path.
      return;
    }
  }
}

/**
 * Removes the ignored paths a run added (see `addedIgnored`), then the directories
 * this leaves empty that are not in `beforeDirs`, and returns how many paths it
 * removed.
 *
 * A path stays, so that the next comparison still lists it, when it is not a plain
 * relative path, a parent of it is not a real directory (nothing is removed through
 * a link), a directory existed there before the run, it holds or lies under a path
 * recorded before the run, or its removal fails.
 */
export async function removeAddedIgnored(
  workspace: string,
  before: WorkspaceState,
  beforeDirs: ReadonlySet<string>,
  after: WorkspaceState,
): Promise<number> {
  const recorded = new Set(before.entries.map(entryPath));
  const holdsRecorded = new Set(
    [...recorded].flatMap((path) => [...parentsOf(path), path]),
  );
  const removed: string[] = [];
  for (const path of addedIgnored(before, after).map(entryPath)) {
    const mustStay =
      path.split("/").some((part) => ["", ".", ".."].includes(part)) ||
      beforeDirs.has(path) ||
      holdsRecorded.has(path) ||
      parentsOf(path).some((parent) => recorded.has(parent));
    if (mustStay || !(await hasRealParents(workspace, path))) {
      continue;
    }
    try {
      // A link is removed itself; a tree is removed without following its links.
      await rm(join(workspace, path), { recursive: true, force: true });
      removed.push(path);
    } catch {
      // The path stays listed, which fails the comparison.
    }
  }
  for (const path of removed) {
    await removeEmptyParents(workspace, path, beforeDirs);
  }
  return removed.length;
}

function modified(message: string): StageError {
  return new StageError("STAGE_WORKSPACE_MODIFIED", message);
}

/** Fails on any change or untracked file; ignored files may exist. */
export function requireClean(state: WorkspaceState, role: string): void {
  const changes = state.entries.filter((entry) => !entry.startsWith(ignoredPrefix));
  if (changes.length > 0) {
    throw modified(`The workspace has changes before ${role}:\n${changes.join("\n")}`);
  }
}

/**
 * Fails unless `after` is at the same `HEAD` and lists exactly the entries of `before`,
 * ignored files included. The message lists added (`+`) and removed (`-`) entries.
 * Callers read `after` once `removeAddedIgnored` has removed what it may of the
 * ignored paths a run added.
 */
export function requireSame(
  before: WorkspaceState,
  after: WorkspaceState,
  role: string,
): void {
  if (after.head !== before.head) {
    throw modified(`${role} moved HEAD from ${before.head} to ${after.head}`);
  }
  const added = after.entries.filter((entry) => !before.entries.includes(entry));
  const removed = before.entries.filter((entry) => !after.entries.includes(entry));
  const lines = [
    ...added.map((entry) => `+ ${entry}`),
    ...removed.map((entry) => `- ${entry}`),
  ];
  if (lines.length > 0) {
    throw modified(`${role} changed the workspace:\n${lines.join("\n")}`);
  }
}
