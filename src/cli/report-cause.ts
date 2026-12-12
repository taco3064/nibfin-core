// The cause code a failed job command leaves for nibfin-host, which records it as the
// job's result (Proposal R1.14, R4.58).
import { rm, writeFile } from "node:fs/promises";
import { causeCodePattern, codeOf } from "../stages/pending.ts";
import { type CliIo, describeFailure } from "./failure.ts";

/**
 * Writes `{"code": …}` of `cause` to `NIBFIN_RESULT_FILE`, when that variable is set.
 * The job's agent can write to that directory, so whatever is at the path is removed
 * first, also when `cause` has no cause code and nothing is written, and the file is
 * created anew so that no link is followed. A failure is only logged.
 */
export async function reportCause(
  io: CliIo,
  env: NodeJS.ProcessEnv,
  cause: unknown,
): Promise<void> {
  const file = env.NIBFIN_RESULT_FILE;
  if (file === undefined) {
    return;
  }
  const code = codeOf(cause);
  try {
    await rm(file, { force: true });
    if (code !== undefined && causeCodePattern.test(code)) {
      await writeFile(file, `${JSON.stringify({ code })}\n`, { flag: "wx" });
    }
  } catch (error) {
    io.stderr.write(
      `nibfin: could not write the cause code: ${describeFailure(error)}\n`,
    );
  }
}
