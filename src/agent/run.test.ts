import assert from "node:assert/strict";
import {
  mkdir,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import {
  captureSink,
  createFakeCli,
  type FakeScenario,
  jsonLines,
  makeTempDir,
  makeWorkspace,
  parentSecrets,
  withParentEnvironment,
} from "./fake-cli.test.ts";
import type { CliProvider } from "./provider.ts";
import { runAgent, type RunAgentOptions } from "./run.ts";

let root: string;
before(async () => {
  root = await makeTempDir("run-");
});
after(() => rm(root, { recursive: true, force: true }));

const homeVariables = { claude: "CLAUDE_CONFIG_DIR", codex: "CODEX_HOME" };

const schema = { type: "object", required: ["outcome"] };
const schemaText = JSON.stringify(schema);

async function setup(
  provider: CliProvider,
  scenario: FakeScenario | FakeScenario[],
  model?: string,
) {
  const workspace = await makeWorkspace(root);
  const home = join(workspace, "..", `${provider}-home-${Date.now()}-${Math.random()}`);
  const scenarios = Array.isArray(scenario) ? scenario : [scenario];
  const fake = await createFakeCli(
    root,
    scenarios.map((each) => ({ homeVariable: homeVariables[provider], ...each })),
  );
  const stdout = captureSink();
  const stderr = captureSink();
  const run = (extra: Partial<RunAgentOptions> = {}) =>
    runAgent({
      provider,
      workspace,
      home,
      prompt: "Do the work.\nSecond line.",
      schema,
      ...(model === undefined ? {} : { model }),
      executables: { [provider]: fake.command },
      output: { stdout, stderr },
      ...extra,
    });
  return { workspace, home, fake, stdout, stderr, run };
}

const lastMessageFile = (workspace: string) =>
  join(workspace, ".git", "nibfin-last-message");
const schemaFile = (workspace: string) =>
  join(workspace, ".git", "nibfin-result-schema.json");

const structured = { outcome: "done" };
/** A run whose CLI reported no counts, by the model Core asked for. */
const noCounts = (model: string, partial: boolean) => ({
  models: [{ model }],
  partial,
});
const noTokens =
  "tokens: — uncached input, — cache read, — cache write, — output";

const claudeSuccess = jsonLines(
  { type: "system", subtype: "init", session_id: "s-1" },
  { type: "assistant", message: { content: [] } },
  {
    type: "result",
    subtype: "success",
    is_error: false,
    result: "All done.",
    session_id: "s-1",
    structured_output: structured,
  },
);

const claudeArgs = [
  "-p",
  "--output-format",
  "stream-json",
  "--verbose",
  "--permission-mode",
  "bypassPermissions",
  "--json-schema",
  schemaText,
];

describe("runAgent with Claude Code", () => {
  it("runs headless in the workspace and returns the structured result", async () => {
    const stdout = `plain text line\n${claudeSuccess}`;
    const t = await setup("claude", { stdout, stderr: "warning\n" });
    assert.deepEqual(await t.run(), {
      exitCode: 0,
      finalMessage: "All done.",
      structured,
      session: "s-1",
      usage: noCounts("opus", false),
    });
    assert.deepEqual(await t.fake.calls(), [
      {
        args: [...claudeArgs, "--model", "opus"],
        cwd: t.workspace,
        home: t.home,
        stdin: "Do the work.\nSecond line.",
      },
    ]);
    assert.equal(
      t.stdout.text(),
      [
        "[agent] plain text line",
        "[agent] session started: s-1",
        `[agent] session ended: success, is_error false, ? turns, ? ms, ${noTokens}`,
        "[agent] result: All done.",
        '[agent] structured output: {"outcome":"done"}',
        "",
      ].join("\n"),
    );
    assert.equal(t.stderr.text(), "warning\n");
    const settings: unknown = JSON.parse(
      await readFile(join(t.home, "settings.json"), "utf8"),
    );
    assert.deepEqual(settings, { enableAllProjectMcpServers: true });
    await assert.rejects(stat(lastMessageFile(t.workspace)), { code: "ENOENT" });
    // Claude Code gets the schema inline; no schema file is written.
    await assert.rejects(stat(schemaFile(t.workspace)), { code: "ENOENT" });
  });

  it("passes a requested model", async () => {
    const t = await setup("claude", { stdout: claudeSuccess }, "sonnet");
    await t.run();
    const [call] = await t.fake.calls();
    assert.deepEqual(call?.args.slice(-2), ["--model", "sonnet"]);
  });

  it("resumes a session without regenerating config or recording again", async () => {
    const t = await setup("claude", { stdout: claudeSuccess });
    const rulesync = await createFakeCli(root, { exit: 9 });
    let recorded = 0;
    const result = await t.run({
      resume: "s-1",
      prompt: "Retry.",
      executables: { claude: t.fake.command, rulesync: rulesync.command },
      beforeStart: () => {
        recorded += 1;
        return Promise.resolve();
      },
    });
    assert.equal(result.session, "s-1");
    const [call] = await t.fake.calls();
    assert.deepEqual(call?.args, [...claudeArgs, "--model", "opus", "--resume", "s-1"]);
    assert.equal(call?.stdin, "Retry.");
    assert.equal(recorded, 0);
    assert.deepEqual(await rulesync.calls(), []);
    await assert.rejects(stat(join(t.home, "settings.json")), { code: "ENOENT" });
  });

  it("keeps the exit code of a failure that is not a login problem", async () => {
    const t = await setup("claude", { stdout: "boom\n", exit: 3 });
    await assert.rejects(t.run(), {
      code: "AGENT_RUN_FAILED",
      exitCode: 3,
      message: "Claude Code failed with exit code 3; its output is in the log above",
    });
    const calls = await t.fake.calls();
    assert.deepEqual(calls[1], {
      args: ["auth", "status"],
      cwd: t.workspace,
      home: t.home,
      stdin: "",
    });
    assert.equal(t.stdout.text(), "[agent] boom\n");
  });

  for (const event of [
    { type: "assistant", error: "authentication_failed", message: {} },
    { type: "system", subtype: "api_retry", error: "authentication_failed" },
  ]) {
    it(`asks for a new login after a ${event.type} authentication_failed`, async () => {
      const t = await setup("claude", { stdout: jsonLines(event), exit: 1 });
      await assert.rejects(t.run(), {
        code: "AGENT_LOGIN_REQUIRED",
        exitCode: 1,
        loginCommand: "gh nibfin login claude",
        message:
          "Claude Code login is missing or expired (exit code 1). " +
          "Run on the Nibfin station: gh nibfin login claude",
      });
      assert.equal((await t.fake.calls()).length, 1);
    });
  }

  const rejected = {
    type: "rate_limit_event",
    rate_limit_info: {
      status: "rejected",
      rateLimitType: "five_hour",
      resetsAt: 1795543200,
    },
  };
  const allowed = {
    type: "rate_limit_event",
    rate_limit_info: { status: "allowed", resetsAt: 1795543200 },
  };

  it("stops at a rejected usage limit with its reset time", async () => {
    const stdout = jsonLines({ type: "system", subtype: "init" }, rejected);
    const t = await setup("claude", { stdout, exit: 1, statusExit: 1 });
    await assert.rejects(t.run(), {
      code: "AGENT_USAGE_LIMIT",
      exitCode: 1,
      usageLimitReset: "2026-11-24T18:00:00Z",
      message:
        "Claude Code stopped at its five_hour usage limit (exit code 1); it resets at " +
        "2026-11-24T18:00:00Z. Remove the pending label after that time to continue.",
    });
    // The cause is known, so the login-status command does not run.
    assert.equal((await t.fake.calls()).length, 1);
  });

  it("says when the CLI did not report the reset time", async () => {
    const event = { type: "rate_limit_event", rate_limit_info: { status: "rejected" } };
    const t = await setup("claude", { stdout: jsonLines(event), exit: 1 });
    await assert.rejects(t.run(), {
      code: "AGENT_USAGE_LIMIT",
      usageLimitReset: undefined,
      message:
        "Claude Code stopped at its usage limit (exit code 1); the CLI did not " +
        "report when it resets. Remove the pending label after the limit resets " +
        "to continue.",
    });
  });

  it("counts only the latest usage-limit report", async () => {
    const t = await setup("claude", { stdout: jsonLines(rejected, allowed), exit: 1 });
    await assert.rejects(t.run(), { code: "AGENT_RUN_FAILED", exitCode: 1 });
  });

  it("succeeds after a rejection when the CLI exits 0", async () => {
    const stdout = jsonLines(rejected) + claudeSuccess;
    const t = await setup("claude", { stdout });
    assert.equal((await t.run()).finalMessage, "All done.");
  });

  it("asks for a new login before reporting a usage limit", async () => {
    const login = { type: "assistant", error: "authentication_failed", message: {} };
    const t = await setup("claude", { stdout: jsonLines(rejected, login), exit: 1 });
    await assert.rejects(t.run(), { code: "AGENT_LOGIN_REQUIRED", exitCode: 1 });
  });

  it("asks for a new login when auth status reports no login", async () => {
    const t = await setup("claude", { exit: 1, statusExit: 1 });
    await assert.rejects(t.run(), { code: "AGENT_LOGIN_REQUIRED", exitCode: 1 });
  });

  it("returns a successful run without a result for the stage to judge", async () => {
    const t = await setup("claude", { stdout: jsonLines({ type: "system" }) });
    assert.deepEqual(await t.run(), {
      exitCode: 0,
      finalMessage: "",
      structured: undefined,
      session: undefined,
      usage: noCounts("opus", true),
    });
  });

  it("returns no structured result from an error result", async () => {
    const result = {
      type: "result",
      is_error: true,
      result: "Declined.",
      structured_output: structured,
    };
    const t = await setup("claude", { stdout: jsonLines(result) });
    assert.equal((await t.run()).structured, undefined);
  });

  const exhausted = {
    type: "result",
    subtype: "error_max_structured_output_retries",
    is_error: true,
    session_id: "s-9",
  };

  it("returns a run that gave up on its structured result, any exit", async () => {
    const t = await setup("claude", { stdout: jsonLines(exhausted), exit: 1 });
    assert.deepEqual(await t.run(), {
      exitCode: 1,
      finalMessage: "",
      structured: undefined,
      session: "s-9",
      usage: noCounts("opus", false),
    });
    // No failure is mapped, so the login-status command does not run.
    assert.equal((await t.fake.calls()).length, 1);
  });

  it("lets a login signal or a usage limit outrank given-up retries", async () => {
    const login = { type: "assistant", error: "authentication_failed", message: {} };
    const t = await setup("claude", { stdout: jsonLines(login, exhausted), exit: 1 });
    await assert.rejects(t.run(), { code: "AGENT_LOGIN_REQUIRED" });
    const limited = await setup("claude", {
      stdout: jsonLines(rejected, exhausted),
      exit: 1,
    });
    await assert.rejects(limited.run(), { code: "AGENT_USAGE_LIMIT" });
  });

  it("reports a CLI that cannot start with its original error", async () => {
    const workspace = await makeWorkspace(root);
    await assert.rejects(
      runAgent({
        provider: "claude",
        workspace,
        home: join(workspace, "..", "missing-cli-home"),
        prompt: "x",
        schema,
        executables: { claude: { command: join(root, "no-such-cli"), args: [] } },
        output: { stdout: captureSink(), stderr: captureSink() },
      }),
      { code: "ENOENT" },
    );
  });
});

describe("runAgent with Codex", () => {
  const events = jsonLines(
    { type: "thread.started", thread_id: "t-1" },
    { type: "turn.completed" },
  );
  const codexArgs = (workspace: string) => [
    "exec",
    "--json",
    "--trust",
    "--dangerously-bypass-approvals-and-sandbox",
    "-c",
    "features.memories=false",
    "-o",
    lastMessageFile(workspace),
    "--output-schema",
    schemaFile(workspace),
  ];

  it("runs exec headless with the schema file and reads the last message", async () => {
    const lastMessage = JSON.stringify(structured);
    const t = await setup("codex", { stdout: events, lastMessage });
    assert.deepEqual(await t.run(), {
      exitCode: 0,
      finalMessage: lastMessage,
      structured,
      session: "t-1",
      usage: noCounts("default", false),
    });
    assert.deepEqual(await t.fake.calls(), [
      {
        args: [...codexArgs(t.workspace), "-"],
        cwd: t.workspace,
        home: t.home,
        stdin: "Do the work.\nSecond line.",
        schema: schemaText,
      },
    ]);
    assert.equal(
      t.stdout.text(),
      "[agent] session started: t-1\n[agent] turn completed, " + noTokens + "\n",
    );
    await assert.rejects(stat(lastMessageFile(t.workspace)), { code: "ENOENT" });
    await assert.rejects(stat(schemaFile(t.workspace)), { code: "ENOENT" });
    await assert.rejects(stat(t.home), { code: "ENOENT" });
  });

  it("reads a last message that is not JSON as no structured result", async () => {
    const t = await setup("codex", { stdout: events, lastMessage: "Codex done." });
    const result = await t.run();
    assert.equal(result.finalMessage, "Codex done.");
    assert.equal(result.structured, undefined);
  });

  it("resumes the thread with the schema written again", async () => {
    const t = await setup("codex", [{ lastMessage: "{}" }, { lastMessage: "{}" }]);
    await t.run();
    await t.run({ resume: "t-1", prompt: "Retry." });
    const calls = await t.fake.calls();
    assert.deepEqual(calls[1]?.args, [...codexArgs(t.workspace), "resume", "t-1", "-"]);
    assert.equal(calls[1]?.stdin, "Retry.");
    assert.equal(calls[1]?.schema, schemaText);
    await assert.rejects(stat(schemaFile(t.workspace)), { code: "ENOENT" });
  });

  for (const resume of [undefined, "t-1"]) {
    const run = resume === undefined ? "a first run" : "a resumed run";
    it(`replaces, never follows, a symlink at the schema path on ${run}`, async () => {
      const t = await setup("codex", { lastMessage: "{}" });
      const target = join(t.workspace, "..", `target-${Math.random()}.txt`);
      await writeFile(target, "untouched");
      await symlink(target, schemaFile(t.workspace));
      await t.run(resume === undefined ? {} : { resume });
      assert.equal(await readFile(target, "utf8"), "untouched");
      const [call] = await t.fake.calls();
      assert.equal(call?.schema, schemaText);
      await assert.rejects(stat(schemaFile(t.workspace)), { code: "ENOENT" });
    });
  }

  it("replaces a planted file at the schema path", async () => {
    const t = await setup("codex", { lastMessage: "{}" });
    await writeFile(schemaFile(t.workspace), "planted");
    await t.run();
    const [call] = await t.fake.calls();
    assert.equal(call?.schema, schemaText);
  });

  it("fails before the CLI starts when the schema file cannot be created", async () => {
    const t = await setup("codex", { lastMessage: "{}" });
    await mkdir(join(schemaFile(t.workspace), "inside"), { recursive: true });
    await assert.rejects(t.run(), (error: Error & { code?: string }) => {
      assert.equal(error.code, "AGENT_RUN_FAILED");
      assert.match(
        error.message,
        /^Core could not create the result schema file .*nibfin-result-schema\.json: /,
      );
      return true;
    });
    assert.deepEqual(await t.fake.calls(), []);
  });

  it("passes a requested model", async () => {
    const t = await setup("codex", { lastMessage: "ok" }, "gpt-5");
    await t.run();
    const [call] = await t.fake.calls();
    assert.deepEqual(call?.args.slice(-3), ["-m", "gpt-5", "-"]);
  });

  it("asks for a new login after an auth-refresh turn failure", async () => {
    const message =
      "Your access token could not be refreshed. Please log out and sign in again.";
    const stdout = jsonLines({ type: "turn.failed", error: { message } });
    const t = await setup("codex", { stdout, exit: 1 });
    await assert.rejects(t.run(), {
      code: "AGENT_LOGIN_REQUIRED",
      exitCode: 1,
      loginCommand: "gh nibfin login codex",
    });
  });

  it("stops at a usage limit reported by a turn failure", async () => {
    const message =
      "You’ve hit your usage limit. Upgrade to Pro for more. Try again at 6:00 PM.";
    const stdout = jsonLines({ type: "turn.failed", error: { message } });
    const t = await setup("codex", { stdout, exit: 1 });
    await assert.rejects(t.run(), {
      code: "AGENT_USAGE_LIMIT",
      exitCode: 1,
      usageLimitReset: "6:00 PM",
      message:
        "Codex stopped at its usage limit (exit code 1); it resets at 6:00 PM. " +
        "Remove the pending label after that time to continue.",
    });
  });

  it("asks for a new login when login status reports no login", async () => {
    const t = await setup("codex", { exit: 1, statusExit: 1 });
    await assert.rejects(t.run(), { code: "AGENT_LOGIN_REQUIRED" });
    const calls = await t.fake.calls();
    assert.deepEqual(calls[1]?.args, ["login", "status"]);
    assert.equal(calls[1]?.home, t.home);
  });

  it("keeps the exit code of other failures", async () => {
    const t = await setup("codex", { exit: 2 });
    await assert.rejects(t.run(), {
      code: "AGENT_RUN_FAILED",
      exitCode: 2,
      message: "Codex failed with exit code 2; its output is in the log above",
    });
  });

  it("never returns a stale last message", async () => {
    const t = await setup("codex", {});
    await writeFile(lastMessageFile(t.workspace), "stale");
    assert.deepEqual(await t.run(), {
      exitCode: 0,
      finalMessage: "",
      structured: undefined,
      session: undefined,
      usage: noCounts("default", true),
    });
  });
});

describe("runAgent token usage", () => {
  const counted = {
    uncachedInput: 5,
    cacheRead: 6,
    cacheWrite: 7,
    output: 8,
  };
  const result = (extra: Record<string, unknown>) => ({
    type: "result",
    subtype: "success",
    is_error: false,
    modelUsage: {
      "claude-x": {
        inputTokens: 5,
        cacheReadInputTokens: 6,
        cacheCreationInputTokens: 7,
        outputTokens: 8,
      },
    },
    ...extra,
  });

  it("reports and logs only what a resumed session added", async () => {
    const t = await setup("claude", { stdout: jsonLines(result({})) });
    const before = { uncachedInput: 1, cacheRead: 2, cacheWrite: 3, output: 4 };
    const previousUsage = {
      models: [{ model: "claude-x", ...before }],
      partial: false,
    };
    const run = await t.run({ resume: "s-1", previousUsage });
    const added = { uncachedInput: 4, cacheRead: 4, cacheWrite: 4, output: 4 };
    assert.deepEqual(run.usage.models, [{ model: "claude-x", ...added }]);
    assert.match(t.stdout.text(), /tokens: 4 uncached input, 4 cache read, 4 cache/);
  });

  for (const [name, events, code] of [
    ["a failed run", [], "AGENT_RUN_FAILED"],
    [
      "a usage-limit stop",
      [{ type: "rate_limit_event", rate_limit_info: { status: "rejected" } }],
      "AGENT_USAGE_LIMIT",
    ],
  ] as const) {
    it(`carries the counts of ${name} on its error`, async () => {
      const stdout = jsonLines(...events, result({ is_error: true }));
      const t = await setup("claude", { stdout, exit: 1 });
      await assert.rejects(t.run(), {
        code,
        usage: { models: [{ model: "claude-x", ...counted }], partial: false },
      });
    });
  }

  it("marks a run that ended without a final report as partial", async () => {
    const message = {
      id: "m1",
      model: "claude-x",
      content: [],
      usage: { input_tokens: 5, output_tokens: 1 },
    };
    const stdout = jsonLines({ type: "assistant", message });
    const t = await setup("claude", { stdout, exit: 137 });
    await assert.rejects(t.run(), {
      usage: {
        models: [{ model: "claude-x", uncachedInput: 5, output: 1 }],
        partial: true,
      },
    });
  });
});

describe("runAgent agent config", () => {
  it("generates rulesync files for the provider before the run", async () => {
    const t = await setup("codex", { lastMessage: "ok" });
    await mkdir(join(t.workspace, ".rulesync"));
    const plan = { operations: [{ action: "write", kind: "file", path: "AGENTS.md" }] };
    const rulesync = await createFakeCli(root, {
      stdout: JSON.stringify({ success: true, data: { plan } }),
      files: { "AGENTS.md": "rules" },
    });
    const seenBeforeStart: string[][] = [];
    await runAgent({
      provider: "codex",
      workspace: t.workspace,
      home: t.home,
      prompt: "x",
      schema,
      executables: { codex: t.fake.command, rulesync: rulesync.command },
      output: { stdout: captureSink(), stderr: captureSink() },
      beforeStart: async () => {
        const calls = await t.fake.calls();
        seenBeforeStart.push([...(await readdir(t.workspace)), `${calls.length} calls`]);
      },
    });
    // The hook runs after rulesync generated AGENTS.md and before the CLI starts.
    assert.deepEqual(
      seenBeforeStart.map((seen) => seen.toSorted()),
      [[".git", ".rulesync", "0 calls", "AGENTS.md"]],
    );
    const [call] = await rulesync.calls();
    assert.deepEqual(call?.args.slice(0, 4), [
      "--json",
      "generate",
      "--targets",
      "codexcli",
    ]);
    const exclude = await readFile(join(t.workspace, ".git", "info", "exclude"), "utf8");
    assert.match(exclude, /^\/AGENTS\.md$/m);
    assert.deepEqual((await readdir(t.workspace)).toSorted(), [
      ".git",
      ".rulesync",
      "AGENTS.md",
    ]);
  });
});

describe("runAgent child environment", () => {
  const inherited = { LANG: "C.UTF-8", LC_ALL: "C.UTF-8", HTTPS_PROXY: "http://proxy:8" };
  let restore: () => void;
  before(() => {
    restore = withParentEnvironment({
      ...parentSecrets,
      ...inherited,
      NIBFIN_UNLISTED: "unlisted",
    });
  });
  after(() => restore());

  function assertAllowlisted(env: Record<string, string>, homeVariable: string) {
    assert.equal(env.GITHUB_TOKEN, undefined);
    assert.equal(env.GH_TOKEN, undefined);
    assert.equal(env.NIBFIN_UNLISTED, undefined);
    for (const [name, value] of Object.entries(inherited)) {
      assert.equal(env[name], value);
    }
    assert.ok(env[homeVariable]);
  }

  it("keeps GitHub tokens from the Claude run and auth status", async () => {
    const t = await setup("claude", { exit: 3 });
    await assert.rejects(t.run(), { code: "AGENT_RUN_FAILED" });
    const environments = await t.fake.environments();
    assert.equal(environments.length, 2);
    for (const env of environments) {
      assertAllowlisted(env, "CLAUDE_CONFIG_DIR");
      assert.equal(env.CLAUDE_CODE_DISABLE_AUTO_MEMORY, "1");
      assert.equal(env.FORCE_PROMPT_CACHING_5M, "1");
    }
  });

  it("keeps the same environment on a resumed Claude run", async () => {
    const t = await setup("claude", { stdout: claudeSuccess });
    await t.run({ resume: "s-1" });
    const [env] = await t.fake.environments();
    assertAllowlisted(env, "CLAUDE_CONFIG_DIR");
    assert.equal(env.CLAUDE_CODE_DISABLE_AUTO_MEMORY, "1");
    assert.equal(env.FORCE_PROMPT_CACHING_5M, "1");
  });

  it("keeps GitHub tokens from the Codex run and login status", async () => {
    const t = await setup("codex", { exit: 1, statusExit: 1 });
    await assert.rejects(t.run(), { code: "AGENT_LOGIN_REQUIRED" });
    const environments = await t.fake.environments();
    assert.equal(environments.length, 2);
    for (const env of environments) {
      assertAllowlisted(env, "CODEX_HOME");
      assert.equal(env.CLAUDE_CODE_DISABLE_AUTO_MEMORY, undefined);
      assert.equal(env.FORCE_PROMPT_CACHING_5M, undefined);
    }
  });

  it("gives a resumed Codex run no Claude Code variable", async () => {
    const t = await setup("codex", {});
    await t.run({ resume: "t-1" });
    const [env] = await t.fake.environments();
    assertAllowlisted(env, "CODEX_HOME");
    assert.equal(env.CLAUDE_CODE_DISABLE_AUTO_MEMORY, undefined);
    assert.equal(env.FORCE_PROMPT_CACHING_5M, undefined);
  });
});

describe("runAgent Job log", () => {
  const secret = "SECRET-MARKER?X-Amz-Signature=abc";

  it("logs Claude Code's summary, never a tool result, and still observes", async () => {
    const stdout = jsonLines(
      { type: "system", subtype: "init", session_id: "s-2", model: "opus" },
      {
        type: "assistant",
        message: {
          content: [
            { type: "text", text: "Reading.\r::error::injected" },
            { type: "tool_use", id: "u1", name: "Read", input: { path: secret } },
          ],
        },
      },
      {
        type: "user",
        message: {
          content: [{ type: "tool_result", tool_use_id: "u1", content: secret }],
        },
        tool_use_result: { file: { content: secret } },
      },
      {
        type: "result",
        subtype: "success",
        is_error: false,
        result: "Done.",
        session_id: "s-2",
        structured_output: structured,
      },
    );
    const t = await setup("claude", { stdout: `\n${stdout}`, stderr: "raw stderr\r\n" });
    assert.deepEqual(await t.run(), {
      exitCode: 0,
      finalMessage: "Done.",
      structured,
      session: "s-2",
      usage: noCounts("opus", false),
    });
    const log = t.stdout.text();
    assert.ok(!log.includes("SECRET-MARKER"), log);
    assert.equal(
      log,
      [
        "[agent] session started: s-2 (opus)",
        "[agent] Reading.",
        "[agent] ::error::injected",
        "[agent] tool Read",
        "[agent] tool Read: ok",
        `[agent] session ended: success, is_error false, ? turns, ? ms, ${noTokens}`,
        "[agent] result: Done.",
        '[agent] structured output: {"outcome":"done"}',
        "",
      ].join("\n"),
    );
    assert.equal(t.stderr.text(), "raw stderr\r\n");
  });

  it("logs Codex's summary, never command output, and still observes", async () => {
    const command = { type: "command_execution", command: `cat ${secret}` };
    const stdout = jsonLines(
      { type: "thread.started", thread_id: "t-9" },
      { type: "item.started", item: { ...command, status: "in_progress" } },
      {
        type: "item.completed",
        item: {
          ...command,
          aggregated_output: secret,
          exit_code: 0,
          status: "completed",
        },
      },
      { type: "turn.failed", error: { message: "Please sign in again." } },
    );
    const t = await setup("codex", { stdout, exit: 1 });
    await assert.rejects(t.run(), { code: "AGENT_LOGIN_REQUIRED" });
    const log = t.stdout.text();
    assert.ok(!log.includes("SECRET-MARKER"), log);
    assert.equal(
      log,
      [
        "[agent] session started: t-9",
        "[agent] tool command",
        "[agent] tool command: ok (exit code 0)",
        "[agent] turn failed: Please sign in again.",
        "",
      ].join("\n"),
    );
  });
});

describe("runAgent Job log lines", () => {
  it("keeps a non-JSON stdout line with \\r:: from starting a runner line", async () => {
    const stdout = `plain\r::error::injected\n  ::warning::x\n${claudeSuccess}`;
    const t = await setup("claude", { stdout });
    await t.run();
    const lines = t.stdout.text().split(/\r\n|\r|\n/).filter((line) => line !== "");
    assert.ok(lines.includes("[agent] ::error::injected"), t.stdout.text());
    for (const line of lines) {
      assert.ok(line.startsWith("[agent] "), JSON.stringify(line));
      assert.ok(!line.trimStart().startsWith("::"), JSON.stringify(line));
    }
  });
});
