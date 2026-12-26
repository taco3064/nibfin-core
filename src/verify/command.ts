// Runs the command of one `run` stage inside its job container, which holds a checkout
// of the round's target and no GitHub token or Provider login (Proposal R3.69). The
// `verify` and `checks` commands are the only commands `.nibfin/settings.json` may be a
// source of (R7.1).
import { type CommandRunner, plainRunner } from "../agent/commands.ts";
import type { ByteSink } from "../agent/process.ts";
import { childEnvironment } from "../agent/environment.ts";
import { deliveryOf } from "../config/delivery.ts";
import { prepareTools, readNibfinConfig } from "../config/index.ts";
import { StageError } from "../stages/errors.ts";
import { verificationLine, type VerifyStage } from "./line.ts";
import { configFileName } from "../config/file-name.ts";

export interface CommandInput {
  stage: VerifyStage["stage"];
  workspace: string;
  toolCache: string;
  env: NodeJS.ProcessEnv;
  stdout: ByteSink;
  stderr: ByteSink;
}

/** What a test replaces: reading the config and installing its tools. */
export interface CommandDeps {
  readConfig: typeof readNibfinConfig;
  prepareTools: typeof prepareTools;
}

const defaultDeps: CommandDeps = { readConfig: readNibfinConfig, prepareTools };

/** The command the checkout's own `.nibfin/settings.json` declares for the stage. */
function commandOf(
  config: Awaited<ReturnType<typeof readNibfinConfig>>,
  stage: CommandInput["stage"],
): string {
  const line = verificationLine(deliveryOf(config));
  const step = "steps" in line
    ? line.steps.find((item) => item.stage === stage)
    : undefined;
  if (step?.run === undefined) {
    const message = `${configFileName} declares no verify.${stage}.run at this commit`;
    throw new StageError("STAGE_INPUT_INVALID", message);
  }
  return step.run;
}

/**
 * Installs the `.nibfin/settings.json` tools (R7.3) and runs the stage's command with
 * `/bin/sh` in the checkout, with the tools first on `PATH` and only the allowlisted
 * variables. Returns its exit code; a command a signal ended gives 1.
 */
export async function runStageCommand(
  input: CommandInput,
  deps: CommandDeps = defaultDeps,
): Promise<number> {
  const { stage, workspace, toolCache, env, stdout, stderr } = input;
  const config = await deps.readConfig(workspace);
  const command = commandOf(config, stage);
  const entries = await deps.prepareTools(config.tools, {
    workspace,
    cacheDir: toolCache,
  });
  const commands = plainRunner;
  const declared = { command, workspace, entries, env, stdout, stderr, commands };
  return runDeclaredCommand(declared);
}

/** One command `.nibfin/settings.json` declares, and where it runs. */
export interface DeclaredCommand {
  command: string;
  workspace: string;
  /** The tool directories, put first on `PATH`. */
  entries: readonly string[];
  env: NodeJS.ProcessEnv;
  stdout: ByteSink;
  stderr: ByteSink;
  /** Covered in an agent job, plain in a verification job. */
  commands: CommandRunner;
}

/**
 * Runs a declared command with `/bin/sh` in the checkout, with empty stdin and only
 * the allowlisted variables. Returns its exit code. A command a signal ended gives 1,
 * or 128 plus the signal's number when it ran behind the cover over the login.
 */
export async function runDeclaredCommand(input: DeclaredCommand): Promise<number> {
  const { command, workspace, entries, env, stdout, stderr } = input;
  const path = [...entries, env.PATH].filter(Boolean).join(":");
  const { exitCode } = await input.commands.streamed({
    command: { command: "/bin/sh", args: ["-c"] },
    args: [command],
    cwd: workspace,
    env: childEnvironment(env, { PATH: path }),
    stdin: "",
    stdout,
    stderr,
    onLine: () => undefined,
  });
  return exitCode ?? 1;
}
