import assert from "node:assert/strict";
import { rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { makeTempDir } from "./fake-cli.test.ts";
import { newLogState } from "./log.ts";
import {
  type HeadlessRun,
  isCliProvider,
  jobProviders,
  loginCommand,
  providers,
  providerSpecs,
} from "./provider.ts";

let root: string;
before(async () => {
  root = await makeTempDir("provider-");
});
after(() => rm(root, { recursive: true, force: true }));

const run: HeadlessRun = {
  model: undefined,
  lastMessageFile: "/last",
  schema: '{"type":"object"}',
  schemaFile: "/schema.json",
  resume: undefined,
};

describe("providerSpecs", () => {
  it("covers every CLI provider", () => {
    assert.deepEqual(Object.keys(providerSpecs).toSorted(), [...providers].toSorted());
  });

  it("offers only the CLI providers and accepts scripted for a Job", () => {
    assert.deepEqual(providers, ["codex", "claude"]);
    assert.deepEqual(jobProviders, ["codex", "claude", "scripted"]);
    assert.deepEqual(jobProviders.filter(isCliProvider), providers);
  });

  it("describes Claude Code", () => {
    const spec = providerSpecs.claude;
    assert.equal(spec.executable, "claude");
    assert.equal(spec.configHomeVariable, "CLAUDE_CONFIG_DIR");
    assert.deepEqual(spec.runEnvironment, { CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" });
    assert.equal(spec.rulesyncTarget, "claudecode");
    assert.equal(spec.defaultModel, "opus");
    assert.deepEqual(spec.loginStatusArgs, ["auth", "status"]);
    assert.equal(spec.schemaInFile, false);
    const fixed = [
      "-p",
      "--output-format",
      "stream-json",
      "--verbose",
      "--permission-mode",
      "bypassPermissions",
      "--json-schema",
      '{"type":"object"}',
    ];
    assert.deepEqual(spec.headlessArgs({ ...run, model: "opus" }), [
      ...fixed,
      "--model",
      "opus",
    ]);
    assert.deepEqual(spec.headlessArgs({ ...run, model: "opus", resume: "s-1" }), [
      ...fixed,
      "--model",
      "opus",
      "--resume",
      "s-1",
    ]);
  });

  it("reads Claude Code's structured result from the stream", () => {
    const spec = providerSpecs.claude;
    assert.deepEqual(spec.readStructured({ outcome: "done" }, "text"), {
      outcome: "done",
    });
    assert.equal(spec.readStructured(undefined, '{"outcome": "done"}'), undefined);
    assert.equal(spec.structuredFromEvent({ type: "assistant" }), undefined);
    assert.equal(spec.sessionFromEvent({ type: "result", session_id: "s" }), "s");
    const init = { type: "system", subtype: "init", session_id: "s" };
    assert.deepEqual(spec.logLines(init, newLogState()), ["session started: s"]);
  });

  it("describes Codex", () => {
    const spec = providerSpecs.codex;
    assert.equal(spec.executable, "codex");
    assert.equal(spec.configHomeVariable, "CODEX_HOME");
    assert.deepEqual(spec.runEnvironment, {});
    assert.equal(spec.rulesyncTarget, "codexcli");
    assert.equal(spec.defaultModel, undefined);
    assert.deepEqual(spec.loginStatusArgs, ["login", "status"]);
    assert.equal(spec.schemaInFile, true);
    const fixed = [
      "exec",
      "--json",
      "--trust",
      "--dangerously-bypass-approvals-and-sandbox",
      "-c",
      "features.memories=false",
      "-o",
      "/last",
      "--output-schema",
      "/schema.json",
    ];
    assert.deepEqual(spec.headlessArgs(run), [...fixed, "-"]);
    assert.deepEqual(spec.headlessArgs({ ...run, model: "gpt-5" }), [
      ...fixed,
      "-m",
      "gpt-5",
      "-",
    ]);
    assert.deepEqual(spec.headlessArgs({ ...run, resume: "t-1" }), [
      ...fixed,
      "resume",
      "t-1",
      "-",
    ]);
  });

  it("reads Codex's structured result from the last message", () => {
    const spec = providerSpecs.codex;
    assert.deepEqual(spec.readStructured(undefined, '{"outcome": "done"}'), {
      outcome: "done",
    });
    assert.equal(spec.readStructured({ outcome: "x" }, "not JSON"), undefined);
    assert.equal(spec.readStructured(undefined, undefined), undefined);
    assert.equal(spec.structuredFromEvent({ type: "result" }), undefined);
    assert.equal(spec.sessionFromEvent({ type: "thread.started", thread_id: "t" }), "t");
    const started = { type: "thread.started", thread_id: "t" };
    assert.deepEqual(spec.logLines(started, newLogState()), ["session started: t"]);
  });

  it("leaves the Codex home alone; Codex saves trust itself", async () => {
    const home = join(root, "codex-home");
    await providerSpecs.codex.prepareHome(home);
    await assert.rejects(stat(home), { code: "ENOENT" });
  });
});

describe("loginCommand", () => {
  it("names the provider in the re-login command", () => {
    assert.equal(loginCommand("claude"), "gh nibfin login --provider claude");
    assert.equal(loginCommand("codex"), "gh nibfin login --provider codex");
  });
});
