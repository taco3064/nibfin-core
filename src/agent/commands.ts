// How Core starts a program of its own: a declared check, Git, rulesync and the tool
// installs. In an agent job each of them can run code the repository controls, so it
// starts behind a cover that leaves the Claude login folder empty (the image's
// `core-command` script). The host, verification jobs and unit tests have no login in
// reach and start programs as they are. Only the code chooses between the two; no
// variable or repository setting does.
import { join } from "node:path";
import { childEnvironment } from "./environment.ts";
import { AgentError } from "./errors.ts";
import {
  checkOutputLimit,
  type GuardPaths,
  imageGuardPaths,
  loaderArguments,
} from "./login-guard.ts";
import {
  type CapturedResult,
  describeExit,
  type ExitStatus,
  type ProcessRequest,
  runCaptured,
  runStreaming,
  type StreamingRequest,
} from "./process.ts";

/** Starts one program, with its output captured or streamed. */
export interface CommandRunner {
  captured: (request: ProcessRequest) => Promise<CapturedResult>;
  streamed: (request: StreamingRequest) => Promise<ExitStatus>;
}

/** Starts a program as it is, for where no login is in reach. */
export const plainRunner: CommandRunner = {
  captured: runCaptured,
  streamed: runStreaming,
};

/** Git where the official image has it, never a `git` found on the `PATH`. */
const imageGit = "/usr/bin/git";

function notStarted(program: string, detail: string, cause?: unknown): AgentError {
  const message =
    `The protection of the Claude login could not start, so ${program} was not ` +
    `started. ${detail.slice(-checkOutputLimit)}`;
  return new AgentError("AGENT_LOGIN_PROTECTION_FAILED", message, { cause });
}

/**
 * Starts a program behind the cover, for agent jobs. It keeps the working directory,
 * environment, input and output, and returns the program's own exit code; a program a
 * signal ended gives 128 plus its number. When the program could not be started behind
 * the cover, it does not run at all and this throws
 * `AGENT_LOGIN_PROTECTION_FAILED`.
 */
export function createCoveredRunner(
  paths: GuardPaths = imageGuardPaths,
): CommandRunner {
  /** Runs `request` through `core-command`, which reports the program's start. */
  async function start<T>(
    request: ProcessRequest,
    run: (covered: ProcessRequest) => Promise<T>,
    errorOutput: (result: T | undefined) => string,
  ): Promise<T> {
    const program = request.command.command;
    const { command, args: loader } = loaderArguments(paths);
    let started = false;
    const covered: ProcessRequest = {
      ...request,
      command: {
        command,
        args: [
          ...loader,
          join(paths.dir, "core-command"),
          program === "git" ? imageGit : program,
          ...request.command.args,
        ],
      },
      onReport: () => (started = true),
    };
    let result: T;
    try {
      result = await run(covered);
    } catch (error) {
      throw notStarted(program, String(error), error);
    }
    if (!started) {
      throw notStarted(program, errorOutput(result));
    }
    return result;
  }

  return {
    captured: (request) =>
      start(request, runCaptured, (result) => result!.stderr),
    streamed: (request) => {
      let errors = "";
      const stderr = {
        write(chunk: Uint8Array | string) {
          errors = (errors + Buffer.from(chunk).toString("utf8"))
            .slice(-checkOutputLimit);
          return request.stderr.write(chunk);
        },
      };
      return start(
        request,
        (covered) => runStreaming({ ...request, ...covered, stderr }),
        () => errors,
      );
    },
  };
}

export const coveredRunner: CommandRunner = createCoveredRunner();

/**
 * Removes a folder with everything in it, through `commands`. Behind the cover, a
 * process that swaps a subfolder for a link to the login folder during the removal
 * leads it to an empty folder.
 */
export async function removeTree(
  commands: CommandRunner["captured"],
  path: string,
): Promise<void> {
  const { status, stderr } = await commands({
    command: { command: "/bin/rm", args: ["-rf", "--"] },
    args: [path],
    cwd: "/",
    env: childEnvironment(process.env, {}),
  });
  if (status.exitCode !== 0) {
    const message = `Could not remove ${path} (${describeExit(status)}): `;
    throw new Error(message + stderr.trim());
  }
}

/**
 * Runs `work` and removes the folder at `path` afterwards. A failed removal never
 * replaces the error of `work`; after a successful `work` it is thrown.
 */
export async function removedAfter<T>(
  commands: CommandRunner,
  path: string,
  work: () => Promise<T>,
): Promise<T> {
  let result: T;
  try {
    result = await work();
  } catch (error) {
    await removeTree(commands.captured, path).catch(() => undefined);
    throw error;
  }
  await removeTree(commands.captured, path);
  return result;
}
