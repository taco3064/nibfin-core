import { dirname, join } from "node:path";
import type { CommandRunner } from "./commands.ts";
import { childEnvironment } from "./environment.ts";
import { AgentError } from "./errors.ts";
import { isDirectory } from "./fs.ts";
import { gitPath } from "./git-path.ts";
import { isRecord, type JsonRecord, parseJsonRecord } from "./json.ts";
import { type Command, describeExit } from "./process.ts";
import { resolveCommand } from "./resolve-command.ts";

export const rulesyncFeatures = "rules,mcp,skills";

export interface GenerateAgentConfigOptions {
  workspace: string;
  /** The rulesync target, such as `claudecode`. */
  target: string;
  rulesync: Command;
  commands: CommandRunner;
}

function planOperations(document: JsonRecord | undefined): unknown[] | undefined {
  const data = document?.data;
  const plan = isRecord(data) ? data.plan : undefined;
  const operations = isRecord(plan) ? plan.operations : undefined;
  return Array.isArray(operations) ? operations : undefined;
}

/** The files a `rulesync --json generate` run wrote, relative to the workspace. */
function writtenPaths(stdout: string): string[] | undefined {
  const operations = planOperations(parseJsonRecord(stdout));
  if (operations === undefined) {
    return undefined;
  }
  const paths = operations
    .filter(isRecord)
    .filter((operation) => operation.action === "write")
    .map((operation) => operation.path)
    .filter((path) => typeof path === "string");
  return [...new Set(paths)];
}

/** An anchored gitignore pattern that matches exactly `path`. */
export function excludePattern(path: string): string {
  return `/${path.replace(/[\\*?[\] ]/g, "\\$&")}`;
}

/** Prints the file `$1`, if it exists. */
const readScript = 'if [ -e "$1" ]; then /bin/cat -- "$1"; fi';
/** Appends stdin to the file `$2` in the folder `$1`, which it creates. */
const appendScript = '/bin/mkdir -p -- "$1" && /bin/cat >> "$2"';

/**
 * Runs a fixed `sh` script through `commands` and returns its stdout. The file it
 * reads or writes is one the repository's commands can turn into a link, so in an
 * agent job it is followed behind the cover only.
 */
async function shell(
  commands: CommandRunner,
  script: string,
  args: readonly string[],
  stdin = "",
): Promise<string> {
  const chunks: Buffer[] = [];
  let errors = "";
  const status = await commands.streamed({
    command: { command: "/bin/sh", args: ["-c", script, "sh"] },
    args,
    cwd: "/",
    env: childEnvironment(process.env, {}),
    stdin,
    stdout: { write: (chunk) => chunks.push(Buffer.from(chunk as Uint8Array)) },
    stderr: { write: (chunk) => (errors += String(chunk)) },
    onLine: () => undefined,
  });
  if (status.exitCode !== 0) {
    throw new Error(`Could not update the Git exclude file: ${errors.trim()}`);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** Appends `paths` to the repository's `info/exclude` so they are never committed. */
export async function excludeFromGit(
  workspace: string,
  paths: readonly string[],
  commands: CommandRunner,
): Promise<void> {
  const file = await gitPath(workspace, "info/exclude", commands);
  const existing = await shell(commands, readScript, [file]);
  const present = new Set(existing.split(/\r?\n/));
  const additions = paths.map(excludePattern).filter((pattern) => !present.has(pattern));
  if (additions.length === 0) {
    return;
  }
  const separator = existing === "" || existing.endsWith("\n") ? "" : "\n";
  const text = `${separator}${additions.join("\n")}\n`;
  await shell(commands, appendScript, [dirname(file), file], text);
}

/**
 * Generates the provider's rules, MCP and skill files from `.rulesync/` and
 * keeps them out of commits. A workspace without `.rulesync/` is left as is.
 * Returns the generated paths.
 */
export async function generateAgentConfig(
  options: GenerateAgentConfigOptions,
): Promise<string[]> {
  const { workspace, target, commands } = options;
  if (!isDirectory(join(workspace, ".rulesync"))) {
    return [];
  }
  const args = [
    "--json",
    "generate",
    "--targets",
    target,
    "--features",
    rulesyncFeatures,
  ];
  // rulesync runs between agent runs, while a command's background process may still
  // be there: SIGUSR1 must not open its inspector.
  const env = childEnvironment(process.env, { NODE_OPTIONS: "--disable-sigusr1" });
  // Resolved here, so its script runs on Core's Node, never on a `node` that its first
  // line would look up on the `PATH`.
  const rulesync = await resolveCommand(options.rulesync, workspace, env.PATH);
  const { status, stdout, stderr } = await commands.captured({
    command: rulesync,
    args,
    cwd: workspace,
    env,
  });
  const output = `${stdout}${stderr}`;
  if (status.exitCode !== 0) {
    const message = `rulesync generate failed with ${describeExit(status)}`;
    throw new AgentError("AGENT_CONFIG_GENERATION_FAILED", message, {
      exitCode: status.exitCode,
      output,
    });
  }
  const paths = writtenPaths(stdout);
  if (paths === undefined) {
    const message = "rulesync generate printed no file plan";
    throw new AgentError("AGENT_CONFIG_GENERATION_FAILED", message, {
      exitCode: 0,
      output,
    });
  }
  await excludeFromGit(workspace, paths, commands);
  return paths;
}
