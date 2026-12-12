// The cause code Core left in the job's `out` directory when its command failed. The
// container can write anything there, so the file is read as untrusted input.
import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { causeCodePattern } from "../stages/pending.ts";

/** The file's name in the job's `out` directory. */
export const resultFile = "result.json";

/** A larger file is not Core's. */
const sizeLimit = 4096;

/**
 * The cause code Core reported for the job of `jobDir`; `undefined` when there is none:
 * no file, a symbolic link or other non-regular file, one over 4 KiB, or one that does
 * not hold a cause code.
 */
export async function readReportedCause(jobDir: string): Promise<string | undefined> {
  const path = join(jobDir, "out", resultFile);
  try {
    const found = await lstat(path);
    if (!found.isFile() || found.size > sizeLimit) {
      return undefined;
    }
    const { code } = JSON.parse(await readFile(path, "utf8")) as { code?: unknown };
    return typeof code === "string" && causeCodePattern.test(code) ? code : undefined;
  } catch {
    return undefined;
  }
}
