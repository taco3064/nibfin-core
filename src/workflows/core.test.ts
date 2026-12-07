import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { makeTempDir } from "../agent/fake-cli.test.ts";
import { writeCoreWorkflows } from "./core.ts";
import { renderWorkflows } from "./render.ts";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const entry = fileURLToPath(new URL("./regenerate.ts", import.meta.url));

describe("Core's committed workflow files", () => {
  // Nibfin Plus starts the e2e retest after a delivery (core #912), so Core no
  // longer commits the rendered e2e notify workflow. A later cleanup removes the
  // renderer.
  it("include none of the rendered workflows", async () => {
    const names = await readdir(join(repoRoot, ".github/workflows"));
    const rendered = Object.keys(renderWorkflows())
      .map((path) => path.split("/").at(-1));
    assert.deepEqual(names.filter((name) => rendered.includes(name)), []);
  });
});

describe("writeCoreWorkflows", () => {
  let root: string;
  before(async () => {
    root = await makeTempDir("core-workflows-");
  });
  after(() => rm(root, { recursive: true, force: true }));

  it("writes the rendered file and deletes nothing", async () => {
    const dir = join(root, ".github/workflows");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "ci.yml"), "name: CI\n");
    await writeFile(join(dir, "nibfin-e2e-notify.yml"), "stale\n");
    const rendered = renderWorkflows();
    assert.deepEqual(await writeCoreWorkflows(root), Object.keys(rendered));
    for (const [path, content] of Object.entries(rendered)) {
      assert.equal(await readFile(join(root, path), "utf8"), content);
    }
    assert.equal(await readFile(join(dir, "ci.yml"), "utf8"), "name: CI\n");
  });

  it("is what npm run render:workflows runs, in the current directory", async () => {
    const cwd = await makeTempDir("core-workflows-entry-");
    try {
      const result = spawnSync(process.execPath, [entry], { cwd, encoding: "utf8" });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, "Wrote .github/workflows/nibfin-e2e-notify.yml\n");
      assert.deepEqual(await readdir(join(cwd, ".github/workflows")), [
        "nibfin-e2e-notify.yml",
      ]);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
});
