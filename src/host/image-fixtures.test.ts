// Shared test support for the image check: small copies of the official and a project
// image's file system. It holds no tests of its own.
import { chmod, cp, mkdir, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { makeTempDir } from "../agent/fake-cli.test.ts";

export const path =
  ["/usr/local/sbin", "/usr/local/bin", "/usr/sbin", "/usr/bin", "/bin"];
export const modules = "/usr/local/lib/node_modules";
export const native = `${modules}/@openai/codex/node_modules/native/codex`;

export async function write(root: string, file: string, text = file, mode = 0o755) {
  const full = join(root, file);
  await mkdir(dirname(full), { recursive: true });
  await writeFile(full, text);
  await chmod(full, mode);
}

export async function link(root: string, file: string, target: string) {
  await mkdir(dirname(join(root, file)), { recursive: true });
  await symlink(target, join(root, file));
}

/** A small copy of the official image's layout. */
async function official(root: string) {
  const env = "#!/usr/bin/env node\n";
  await write(root, "/usr/local/bin/node", "node");
  await write(root, "/usr/local/bin/docker-entrypoint.sh",
    "#!/bin/sh\nexec \"$@\"\n");
  await write(root, "/opt/nibfin/dist/cli/main.js", env);
  await link(root, "/usr/local/bin/nibfin", "/opt/nibfin/dist/cli/main.js");
  await write(root, `${modules}/@anthropic-ai/claude-code/bin/claude.exe`, "claude");
  await link(root, "/usr/local/bin/claude",
    "../lib/node_modules/@anthropic-ai/claude-code/bin/claude.exe");
  await write(root, `${modules}/@openai/codex/bin/codex.js`, env);
  await write(root, native, "native");
  await link(root, "/usr/local/bin/codex",
    "../lib/node_modules/@openai/codex/bin/codex.js");
  await write(root, `${modules}/rulesync/dist/cli/index.js`, env);
  await link(root, "/usr/local/bin/rulesync",
    "../lib/node_modules/rulesync/dist/cli/index.js");
  await write(root, "/usr/bin/env", "env");
  await write(root, "/usr/bin/dash", "dash");
  await link(root, "/usr/bin/sh", "dash");
  await link(root, "/bin", "usr/bin");
  for (const dir of ["/usr/local/sbin", "/workspace", "/etc", "/proc"]) {
    await mkdir(join(root, dir), { recursive: true });
  }
}

export async function images(
  change: (root: string) => Promise<unknown> = async () => {},
) {
  const dir = await makeTempDir("image-check-");
  const officialRoot = join(dir, "official");
  const projectRoot = join(dir, "project");
  await official(officialRoot);
  await cp(officialRoot, projectRoot,
    { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
  await change(projectRoot);
  return { officialRoot, projectRoot };
}

/** The `nibfin image-check` arguments that compare the two roots. */
export const checkArgs = (roots: Awaited<ReturnType<typeof images>>) => [
  "--official", roots.officialRoot, "--root", roots.projectRoot,
  "--official-path", path.join(":"), "--project-path", path.join(":"),
  "--workdir", "/workspace",
];
