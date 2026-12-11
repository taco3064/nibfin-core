import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { makeTempDir } from "../agent/fake-cli.test.ts";
import { capture } from "../cli/fake-io.test.ts";
import { defaultRunDeps } from "../cli/run.ts";
import { readNibfinConfig } from "../config/index.ts";
import { type CommandDeps, runStageCommand } from "./command.ts";

/** A checkout with `config` as its `.nibfin/settings.json`, and an empty tool cache. */
async function checkout(config: object) {
  const root = await makeTempDir("verify-command-");
  const workspace = join(root, "workspace");
  await mkdir(workspace);
  await mkdir(join(workspace, ".nibfin"));
  await writeFile(join(workspace, ".nibfin", "settings.json"), JSON.stringify(config));
  return { workspace, toolCache: join(root, "tools") };
}

async function run(config: object, deps?: Partial<CommandDeps>) {
  const dirs = await checkout(config);
  const output: string[] = [];
  const sink = { write: (chunk: Uint8Array | string) => output.push(String(chunk)) };
  const env = {
    PATH: process.env.PATH,
    NIBFIN_GITHUB_TOKEN: "ghs_secret",
    NIBFIN_JOB: "{}",
  };
  const input = { stage: "test" as const, ...dirs, env, stdout: sink, stderr: sink };
  const prepared: unknown[] = [];
  const code = await runStageCommand(input, {
    readConfig: readNibfinConfig,
    prepareTools: (tools, options) => {
      prepared.push([tools, options]);
      return Promise.resolve(["/nibfin/tools/node/24.0.0/bin"]);
    },
    ...deps,
  });
  return { code, output: output.join(""), prepared, ...dirs };
}

const stage = (command: string, extra: object = {}) =>
  ({ verify: { test: { run: command } }, ...extra });

describe("the command of a run stage", () => {
  it("runs the checkout's own command in it, with the tools on PATH", async () => {
    const command = 'pwd; echo "$PATH"; env; echo oops >&2';
    const result = await run(stage(command, { tools: { node: "24.0.0" } }));
    assert.equal(result.code, 0);
    assert.ok(result.output.includes(result.workspace));
    assert.match(result.output, /\/nibfin\/tools\/node\/24\.0\.0\/bin:/);
    assert.match(result.output, /oops/);
    assert.doesNotMatch(result.output, /NIBFIN_|ghs_secret/);
    assert.deepEqual(result.prepared, [[
      { node: "24.0.0" },
      { workspace: result.workspace, cacheDir: result.toolCache },
    ]]);
  });

  it("passes the toolchain variables of the job's image to the command", async () => {
    const dirs = await checkout(stage("env"));
    const output: string[] = [];
    const sink = { write: (chunk: Uint8Array | string) => output.push(String(chunk)) };
    const env = { PATH: process.env.PATH, CARGO_HOME: "/opt/cargo", JAVA_HOME: "/jdk" };
    await runStageCommand(
      { stage: "test", ...dirs, env, stdout: sink, stderr: sink },
      { readConfig: readNibfinConfig, prepareTools: () => Promise.resolve([]) },
    );
    assert.match(output.join(""), /^CARGO_HOME=\/opt\/cargo$/m);
    assert.match(output.join(""), /^JAVA_HOME=\/jdk$/m);
  });

  it("gives the exit code of a failing command", async () => {
    assert.equal((await run(stage("echo no; exit 3"))).code, 3);
  });

  it("gives 1 for a command a signal ended", async () => {
    assert.equal((await run(stage("kill -TERM $$"))).code, 1);
  });

  it("runs nothing for a stage that is no command at this commit", async () => {
    for (const config of [
      {},
      { waitForCi: true, ...stage("exit 0") },
      { verify: { test: { workflow: "test.yml" } } },
      { verify: { e2e: { run: "exit 0" } } },
    ]) {
      await assert.rejects(run(config), { code: "STAGE_INPUT_INVALID" });
    }
  });
});

describe("nibfin verify-run", () => {
  const command = ["verify-run", "--stage", "test"];
  const cli = async (config: object, args = command, killed = 0) => {
    const { workspace, toolCache } = await checkout(config);
    const env = {
      PATH: process.env.PATH,
      NIBFIN_WORKSPACE: workspace,
      NIBFIN_TOOL_CACHE: toolCache,
    };
    const oomKills = () => Promise.resolve(killed);
    return capture(args, { ...defaultRunDeps, env, oomKills });
  };

  it("exits with the command's exit code", async () => {
    const result = await cli(stage("echo ran; exit 4"));
    assert.equal(result.code, 4);
    assert.match(result.stdout, /ran/);
  });

  it("exits 137 when a failed command lost a process for lack of memory", async () => {
    const result = await cli(stage("exit 4"), command, 1);
    assert.equal(result.code, 137);
    assert.match(result.stderr, /JOB_MEMORY_EXHAUSTED: .*\. The command exited 4\.\n$/);
    assert.match(result.stderr, /\(`--jobs`\).*\(`--memory`\)/);
    assert.doesNotMatch(result.stderr, /pending|Job was ended/);
  });

  it("only logs a process killed under a command that passed", async () => {
    const result = await cli(stage("exit 0"), command, 1);
    assert.equal(result.code, 0);
    assert.match(result.stdout, /for lack of memory; the job still succeeded/);
    assert.equal(result.stderr, "");
  });

  it("prints the code of a failure before the command and exits 1", async () => {
    const result = await cli({ verify: 5 });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /CONFIG_INVALID/);
  });

  it("takes only --stage test or e2e", async () => {
    for (const args of [
      ["verify-run"],
      ["verify-run", "--stage", "deploy"],
      ["verify-run", "--repo", "test"],
    ]) {
      const result = await cli(stage("exit 0"), args);
      assert.equal(result.code, 1);
      assert.match(result.stderr, /only --stage/);
    }
  });
});
