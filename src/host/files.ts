// Removing a job's directory as the job template's clean up does: a stage may leave
// read-only directories (such as Go's module cache), so every directory is made
// writable first. Symbolic links are removed, never followed.
import { chmod, lstat, readdir, rm } from "node:fs/promises";
import { join } from "node:path";

async function makeWritable(path: string): Promise<void> {
  const stats = await lstat(path);
  if (!stats.isDirectory()) {
    return;
  }
  await chmod(path, (stats.mode & 0o7777) | 0o700);
  for (const name of await readdir(path)) {
    await makeWritable(join(path, name));
  }
}

/** Removes `path` and everything under it; a missing path is fine. */
export async function removeTree(path: string): Promise<void> {
  try {
    await makeWritable(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }
  await rm(path, { recursive: true, force: true });
}
