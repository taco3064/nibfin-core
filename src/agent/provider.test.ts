import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { newLogState } from "./log.ts";
import {
  type HeadlessRun,
  jobProviders,
  loginCommand,
  providers,
  providerSpecs,
} from "./provider.ts";

const run: HeadlessRun = {
  model: undefined,
  schema: '{"type":"object"}',
  resume: undefined,
};

describe("providerSpecs", () => {
  it("covers every CLI provider", () => {
    assert.deepEqual(Object.keys(providerSpecs).toSorted(), [...providers].toSorted());
  });

  it("offers only the CLI providers and accepts scripted for a Job", () => {
    assert.deepEqual(providers, ["claude"]);
    assert.deepEqual(jobProviders, ["claude", "scripted"]);
  });

  it("describes Claude Code", () => {
    const spec = providerSpecs.claude;
    assert.equal(spec.executable, "/usr/local/bin/claude");
    assert.equal(spec.configHomeVariable, "CLAUDE_CONFIG_DIR");
    assert.deepEqual(spec.runEnvironment, {
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
      FORCE_PROMPT_CACHING_5M: "1",
    });
    assert.equal(spec.rulesyncTarget, "claudecode");
    assert.equal(spec.defaultModel, "opus");
    assert.deepEqual(spec.loginStatusArgs, ["auth", "status"]);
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
    assert.deepEqual(spec.headlessArgs(run), fixed);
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

  it("reads Claude Code's session and log lines from the stream", () => {
    const spec = providerSpecs.claude;
    assert.equal(spec.structuredFromEvent({ type: "assistant" }), undefined);
    assert.equal(spec.sessionFromEvent({ type: "result", session_id: "s" }), "s");
    const init = { type: "system", subtype: "init", session_id: "s" };
    assert.deepEqual(spec.logLines(init, newLogState()), ["session started: s"]);
  });
});

describe("loginCommand", () => {
  it("names the provider in the re-login command", () => {
    assert.equal(loginCommand("claude"), "gh nibfin login claude");
  });
});
