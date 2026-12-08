import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { makeTempDir } from "../agent/fake-cli.test.ts";
import { removeAddedIgnored } from "./workspace.ts";

const state = (paths: readonly string[]) => ({
  head: "0",
  entries: paths.map((path) => `!! ${path}`),
});

/** A workspace holding `cache/`, beside a file that no removal may reach. */
async function layout() {
  const root = await makeTempDir("remove-ignored-");
  const workspace = join(root, "workspace");
  const outside = join(root, "outside");
  await mkdir(join(workspace, "cache"), { recursive: true });
  await mkdir(outside);
  await writeFile(join(outside, "f"), "x");
  return { workspace, outside };
}

function remove(
  workspace: string,
  added: readonly string[],
  before: readonly string[] = [],
  beforeDirs: readonly string[] = [],
) {
  const dirs = new Set(beforeDirs);
  return removeAddedIgnored(workspace, state(before), dirs, state(added));
}

describe("removeAddedIgnored", () => {
  it("removes nothing through a linked, file or missing parent", async () => {
    const { workspace, outside } = await layout();
    await symlink(outside, join(workspace, "cache", "link"));
    await writeFile(join(workspace, "cache", "file"), "x");
    const added = ["cache/link/f", "cache/file/f", "cache/missing/f"];
    assert.equal(await remove(workspace, added), 0);
    assert.equal(existsSync(join(outside, "f")), true);
    assert.equal(existsSync(join(workspace, "cache", "file")), true);
  });

  it("removes only plain relative paths", async () => {
    const { workspace, outside } = await layout();
    const added = ["", ".", "../outside/f", "cache/../../outside/f", `${outside}/f`];
    assert.equal(await remove(workspace, added), 0);
    assert.equal(existsSync(join(outside, "f")), true);
    assert.equal(existsSync(join(workspace, "cache")), true);
  });

  it("keeps a directory that existed before and what lies under a record", async () => {
    const { workspace } = await layout();
    await mkdir(join(workspace, "cache", "was-dir"));
    await mkdir(join(workspace, "cache", "was-repo"));
    await writeFile(join(workspace, "cache", "was-repo", "f"), "x");
    const added = ["cache/was-dir/", "cache/was-repo/f"];
    const before = ["cache/was-repo/"];
    assert.equal(await remove(workspace, added, before, ["cache/was-dir"]), 0);
    assert.equal(existsSync(join(workspace, "cache", "was-dir")), true);
    assert.equal(existsSync(join(workspace, "cache", "was-repo", "f")), true);
  });

  it("leaves a path whose removal fails and removes the others", async () => {
    const { workspace } = await layout();
    await writeFile(join(workspace, "cache", "f"), "x");
    // A name too long for the filesystem makes its removal throw.
    const added = [`cache/${"n".repeat(300)}`, "cache/f"];
    assert.equal(await remove(workspace, added, [], ["cache"]), 1);
    assert.equal(existsSync(join(workspace, "cache", "f")), false);
    assert.equal(existsSync(join(workspace, "cache")), true);
  });
});
