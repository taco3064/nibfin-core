import { required, StageError } from "../stages/index.ts";
import { runStageCommand } from "../verify/command.ts";
import { type CliIo, printFailure } from "./failure.ts";

/** The `nibfin verify-run --stage <stage>` options and environment. */
function readInput(args: readonly string[], env: NodeJS.ProcessEnv) {
  const [flag, value] = args;
  const stage = (["test", "e2e"] as const).find((name) => name === value);
  if (args.length !== 2 || flag !== "--stage" || stage === undefined) {
    throw new StageError("STAGE_INPUT_INVALID", "only --stage <test|e2e> is taken");
  }
  return {
    stage,
    workspace: required(env.NIBFIN_WORKSPACE, "NIBFIN_WORKSPACE"),
    toolCache: required(env.NIBFIN_TOOL_CACHE, "NIBFIN_TOOL_CACHE"),
  };
}

/**
 * `nibfin verify-run`: runs one `run` stage's command and exits with its exit code,
 * which decides whether the stage passed. A failure before the command, such as an
 * invalid `.nibfin/settings.json` or a tool that cannot be installed, is printed with its
 * code and exits 1.
 */
export async function runVerifyRun(
  args: readonly string[],
  io: CliIo,
  env: NodeJS.ProcessEnv,
): Promise<number> {
  try {
    const input = readInput(args, env);
    const { stdout, stderr } = io;
    return await runStageCommand({ ...input, env, stdout, stderr });
  } catch (error) {
    printFailure(io, error);
    return 1;
  }
}
