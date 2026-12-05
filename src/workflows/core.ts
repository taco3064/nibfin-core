import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { renderWorkflows, workflowDir } from "./render.ts";

/**
 * Writes Core's rendered workflow file under `root` and returns its path. It
 * overwrites the rendered name and deletes nothing.
 */
export async function writeCoreWorkflows(root: string): Promise<string[]> {
  const files = renderWorkflows();
  await mkdir(join(root, workflowDir), { recursive: true });
  for (const [path, content] of Object.entries(files)) {
    await writeFile(join(root, path), content);
  }
  return Object.keys(files);
}
