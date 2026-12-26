import { mkdir, mkdtemp, rename } from "node:fs/promises";
import { join } from "node:path";
import { AgentError } from "../agent/errors.ts";
import { isDirectory } from "../agent/fs.ts";
import { ConfigError, messageOf } from "./errors.ts";

function installFailure(tool: string, version: string, cause: unknown): ConfigError {
  const message = `Could not install ${tool} ${version}: ${messageOf(cause)}`;
  return new ConfigError("TOOL_INSTALL_FAILED", message, cause);
}

/**
 * Installs `<cacheRoot>/<tool>/<version>` once. `install` fills a unique temporary
 * directory that is then renamed into place, so only a finished directory counts
 * as installed. When another Job renamed first, its result is used. The temporary
 * directory is removed with `remove` on any failure or collision. A login protection
 * that could not start is passed on as it is. Returns the final directory.
 */
export async function installOnce(
  cacheRoot: string,
  tool: string,
  version: string,
  install: (dir: string) => Promise<void>,
  remove: (dir: string) => Promise<void>,
): Promise<string> {
  const toolDir = join(cacheRoot, tool);
  const final = join(toolDir, version);
  let temp: string;
  try {
    if (isDirectory(final)) {
      return final;
    }
    await mkdir(toolDir, { recursive: true });
    temp = await mkdtemp(join(toolDir, `.${version}-`));
  } catch (error) {
    throw installFailure(tool, version, error);
  }
  // A failed removal never replaces the error that made it necessary.
  const removeAfterFailure = () => remove(temp).catch(() => undefined);
  try {
    await install(temp);
  } catch (error) {
    await removeAfterFailure();
    const unprotected = error instanceof AgentError &&
      error.code === "AGENT_LOGIN_PROTECTION_FAILED";
    throw unprotected ? error : installFailure(tool, version, error);
  }
  try {
    await rename(temp, final);
  } catch (error) {
    if (isDirectory(final)) {
      await remove(temp);
      return final;
    }
    await removeAfterFailure();
    throw installFailure(tool, version, error);
  }
  return final;
}
