import type { CommandRunner } from "../agent/commands.ts";
import { childEnvironment } from "../agent/index.ts";
import { StageError } from "./errors.ts";

/**
 * The committed head and the worktree entries Git reports: changes and untracked
 * files, each file listed on its own. Ignored files (`.gitignore` and
 * `info/exclude`) are not listed.
 */
export interface WorkspaceState {
  head: string;
  /**
   * Records of `git status --porcelain --untracked-files=all -z` as `XY path`, paths
   * unquoted; a rename or copy reads `XY new <- old`.
   */
  entries: string[];
}

async function git(
  commands: CommandRunner,
  workspace: string,
  args: readonly string[],
): Promise<string> {
  const { status, stdout, stderr } = await commands.captured({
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

export async function readWorkspaceState(
  workspace: string,
  commands: CommandRunner,
): Promise<WorkspaceState> {
  const verify = ["rev-parse", "--verify", "HEAD"];
  const head = (await git(commands, workspace, verify)).trim();
  const status = await git(commands, workspace, [
    "status",
    "--porcelain",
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

function modified(message: string): StageError {
  return new StageError("STAGE_WORKSPACE_MODIFIED", message);
}

/** Fails on any change or untracked file; ignored files are not listed. */
export function requireClean(state: WorkspaceState, role: string): void {
  if (state.entries.length > 0) {
    const changes = state.entries.join("\n");
    throw modified(`The workspace has changes before ${role}:\n${changes}`);
  }
}

/**
 * Fails unless `after` is at the same `HEAD` and lists exactly the entries of
 * `before`; ignored files are in neither listing. The message lists added (`+`) and
 * removed (`-`) entries.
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
