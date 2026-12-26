import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { AgentError } from "../agent/errors.ts";
import { ConfigError } from "./errors.ts";
import { makeTempDir } from "./fixtures.test.ts";
import { installOnce } from "./install-dir.ts";

let root: string;
before(async () => {
  root = await makeTempDir("config-install-dir-");
});
after(() => rm(root, { recursive: true, force: true }));

const remove = (dir: string) => rm(dir, { recursive: true, force: true });
const mustNotRun = () => assert.fail("install must not run");

describe("installOnce", () => {
  it("fails when the rename fails and no other Job finished", async () => {
    // The temporary directory vanishes before the rename, so it cannot be moved.
    const install = (dir: string) => rm(dir, { recursive: true });
    await assert.rejects(
      installOnce(root, "node", "1.2.3", install, remove),
      (error: unknown) =>
        error instanceof ConfigError &&
        error.code === "TOOL_INSTALL_FAILED" &&
        error.message.startsWith("Could not install node 1.2.3: ") &&
        (error.cause as NodeJS.ErrnoException).code === "ENOENT",
    );
    assert.deepEqual(await readdir(join(root, "node")), []);
  });

  it("reports an unusable tool directory as an install failure", async () => {
    const cache = await mkdtemp(join(root, "cache-"));
    await writeFile(join(cache, "go"), "not a directory");
    await assert.rejects(
      installOnce(cache, "go", "1.24.2", mustNotRun, remove),
      (error: unknown) =>
        error instanceof ConfigError &&
        error.code === "TOOL_INSTALL_FAILED" &&
        error.message.startsWith("Could not install go 1.24.2: ") &&
        error.cause instanceof Error,
    );
  });
});

describe("installOnce with a failed removal or protection", () => {
  const busy = () => Promise.reject(new Error("busy"));

  it("reports the install's error, not a failed removal", async () => {
    const cache = await mkdtemp(join(root, "cache-"));
    const install = () => Promise.reject(new Error("short read"));
    await assert.rejects(installOnce(cache, "node", "1.2.3", install, busy), {
      code: "TOOL_INSTALL_FAILED",
      message: "Could not install node 1.2.3: short read",
    });
  });

  it("passes on a login protection that could not start", async () => {
    const cache = await mkdtemp(join(root, "cache-"));
    const unprotected = new AgentError("AGENT_LOGIN_PROTECTION_FAILED", "no", {});
    const install = () => Promise.reject(unprotected);
    const installed = installOnce(cache, "node", "1.2.3", install, remove);
    await assert.rejects(installed, unprotected);
    assert.deepEqual(await readdir(join(cache, "node")), []);
  });
});
