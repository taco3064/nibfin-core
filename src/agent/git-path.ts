import { resolve } from "node:path";
import type { CommandRunner } from "./commands.ts";
import { childEnvironment } from "./environment.ts";

/** Resolves `git rev-parse --git-path <name>` to an absolute path. */
export async function gitPath(
  workspace: string,
  name: string,
  commands: CommandRunner,
): Promise<string> {
  const { status, stdout, stderr } = await commands.captured({
    command: { command: "git", args: [] },
    args: ["rev-parse", "--git-path", name],
    cwd: workspace,
    env: childEnvironment(process.env, {}),
  });
  if (status.exitCode !== 0) {
    throw new Error(`git rev-parse --git-path failed: ${stderr.trim()}`);
  }
  return resolve(workspace, stdout.replace(/\r?\n$/, ""));
}
