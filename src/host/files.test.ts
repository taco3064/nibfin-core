import assert from "node:assert/strict";
import { chmod, mkdir, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { makeTempDir } from "../agent/fake-cli.test.ts";
import { removeTree } from "./files.ts";

describe("removeTree", () => {
  it("removes read-only directories without following links", async () => {
    const root = await makeTempDir("host-tree-");
    const outside = join(root, "outside");
    await mkdir(outside);
    await writeFile(join(outside, "keep"), "x");
    const tree = join(root, "tree");
    await mkdir(join(tree, "cache", "mod"), { recursive: true });
    await writeFile(join(tree, "cache", "mod", "f"), "x");
    await symlink(outside, join(tree, "link"));
    await chmod(join(tree, "cache", "mod"), 0o500);
    await chmod(join(tree, "cache"), 0o500);
    await removeTree(tree);
    await assert.rejects(stat(tree), /ENOENT/);
    assert.equal((await stat(join(outside, "keep"))).isFile(), true);
    assert.equal(((await stat(outside)).mode & 0o777).toString(8), "755");
    await removeTree(tree);
  });

  it("reports what it cannot read", async () => {
    const root = await makeTempDir("host-tree-");
    await writeFile(join(root, "file"), "x");
    await assert.rejects(removeTree(join(root, "file", "below")), /ENOTDIR/);
  });
});
