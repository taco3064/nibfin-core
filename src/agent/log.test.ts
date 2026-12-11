import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { captureSink } from "./fake-cli.test.ts";
import {
  claudeLogLines,
  codexLogLines,
  logPrefix,
  logText,
  newLogState,
} from "./log.ts";
import type { AgentEvent } from "./stream.ts";

/** Stands in for tool content that may hold a credential. */
const marker = "SECRET-MARKER?X-Amz-Signature=abc&token=xyz";

function claudeLog(...events: AgentEvent[]): string[] {
  const state = newLogState();
  return events.flatMap((event) => claudeLogLines(event, state));
}

function assertNoMarker(lines: readonly string[]): void {
  for (const line of lines) {
    assert.ok(!line.includes("SECRET-MARKER"), `tool content leaked: ${line}`);
  }
}

/** The lines the GitHub runner reads, which end at `\r\n`, `\r` or `\n`. */
function runnerLines(text: string): string[] {
  return text.split(/\r\n|\r|\n/).filter((line) => line !== "");
}

const noTokens = "tokens: — uncached input, — cache read, — cache write, — output";

describe("logText", () => {
  for (const [name, text] of [
    ["\\n", "one\ntwo"],
    ["\\r", "one\rtwo"],
    ["\\r\\n", "one\r\ntwo"],
  ]) {
    it(`splits on ${name} and prefixes every line`, () => {
      const sink = captureSink();
      logText(sink, text);
      assert.equal(sink.text(), `${logPrefix}one\n${logPrefix}two\n`);
    });
  }

  for (const text of [
    "ok\r::error::x",
    "ok\n::error::x",
    "ok\r\n::error::x",
    "::stop-commands::t",
    "  ::error::indented",
  ]) {
    it(`keeps ${JSON.stringify(text)} from starting a runner line with ::`, () => {
      const sink = captureSink();
      logText(sink, text);
      for (const line of runnerLines(sink.text())) {
        assert.ok(!line.trimStart().startsWith("::"), line);
        assert.ok(line.startsWith(logPrefix), line);
      }
    });
  }

  it("prefixes an empty text as one line", () => {
    const sink = captureSink();
    logText(sink, "");
    assert.equal(sink.text(), `${logPrefix}\n`);
  });
});

describe("claudeLogLines", () => {
  it("reports the session start with its id and model", () => {
    const init = { type: "system", subtype: "init", session_id: "s-1", model: "opus" };
    assert.deepEqual(claudeLog(init), ["session started: s-1 (opus)"]);
    assert.deepEqual(claudeLog({ type: "system", subtype: "init" }), [
      "session started: (no id)",
    ]);
  });

  it("names tool calls and their outcomes without inputs or results", () => {
    const lines = claudeLog(
      {
        type: "assistant",
        message: {
          content: [
            { type: "thinking", thinking: marker },
            { type: "text", text: "Reading the file." },
            { type: "tool_use", id: "t1", name: "Read", input: { path: marker } },
            { type: "server_tool_use", id: "t2", name: "web_fetch", input: marker },
            { type: "web_fetch_tool_result", tool_use_id: "t2", content: marker },
            { type: "tool_use", name: "NoId", input: marker },
            "not a block",
          ],
        },
      },
      {
        type: "user",
        tool_use_result: { stdout: marker },
        message: {
          content: [
            { type: "tool_result", tool_use_id: "t1", content: marker },
            {
              type: "tool_result",
              tool_use_id: "t2",
              is_error: true,
              content: [{ type: "text", text: marker }],
            },
            { type: "tool_result", tool_use_id: "zz", content: marker },
            { type: "tool_result", content: marker },
            { type: "text", text: marker },
          ],
        },
      },
      { type: "user", message: { content: marker } },
      { type: "user" },
      { type: "assistant", message: { content: [{ type: "tool_use" }] } },
    );
    assertNoMarker(lines);
    assert.deepEqual(lines, [
      "Reading the file.",
      "tool Read",
      "tool web_fetch",
      "tool NoId",
      "tool Read: ok",
      "tool web_fetch: error",
      "tool (unknown): ok",
      "tool (unknown): ok",
      "tool (unknown)",
    ]);
  });

  it("prints an assistant text block without text as an empty line", () => {
    const event = { type: "assistant", message: { content: [{ type: "text" }] } };
    assert.deepEqual(claudeLog(event), [""]);
  });

  it("reports an assistant error", () => {
    const event = { type: "assistant", error: "rate_limit", message: { content: [] } };
    assert.deepEqual(claudeLog(event), ["error: rate_limit"]);
  });

  it("handles subagent events the same way", () => {
    const event = {
      type: "assistant",
      parent_tool_use_id: "p",
      message: { content: [{ type: "text", text: "sub" }] },
    };
    assert.deepEqual(claudeLog(event), ["sub"]);
  });

  it("reports API retries", () => {
    const retry = {
      type: "system",
      subtype: "api_retry",
      attempt: 2,
      max_retries: 10,
      retry_delay_ms: 4000,
      error_status: 529,
      error: "server_error",
    };
    assert.deepEqual(claudeLog(retry), [
      "API retry 2/10, status 529, server_error, next in 4000 ms",
    ]);
    assert.deepEqual(claudeLog({ type: "system", subtype: "api_retry" }), [
      "API retry ?/?",
    ]);
  });

  it("reports usage-limit events with sanitised fields", () => {
    const rejected = {
      type: "rate_limit_event",
      rate_limit_info: {
        status: "rejected",
        rateLimitType: "five_hour",
        resetsAt: 1_800_000_000,
      },
    };
    assert.deepEqual(claudeLog(rejected), [
      "usage limit: rejected, five_hour, resets at 2027-01-15T08:00:00Z",
    ]);
    const odd = {
      type: "rate_limit_event",
      rate_limit_info: { status: marker, rateLimitType: marker },
    };
    assert.deepEqual(claudeLog(odd), ["usage limit: unknown"]);
    const bare = { type: "rate_limit_event", rate_limit_info: {} };
    assert.deepEqual(claudeLog(bare), ["usage limit: unknown"]);
    assert.deepEqual(claudeLog({ type: "rate_limit_event" }), []);
  });

  it("reports the session end with errors, result and structured output", () => {
    const result = {
      type: "result",
      subtype: "success",
      is_error: false,
      num_turns: 7,
      duration_ms: 1234,
      result: "All done.",
      structured_output: { outcome: "done" },
      errors: ["first", 3],
      session_id: "s-1",
    };
    assert.deepEqual(claudeLog(result), [
      `session ended: success, is_error false, 7 turns, 1234 ms, ${noTokens}`,
      "error: first",
      "result: All done.",
      'structured output: {"outcome":"done"}',
    ]);
    const failed = { type: "result", is_error: true, result: "" };
    assert.deepEqual(claudeLog(failed), [
      `session ended: (no subtype), is_error true, ? turns, ? ms, ${noTokens}`,
    ]);
  });

  it("prints nothing for other events", () => {
    const lines = claudeLog(
      { type: "system", subtype: "hook_response", output: marker, stdout: marker },
      { type: "system", subtype: "local_command_output", content: marker },
      { type: "system", subtype: "tool_progress", content: marker },
      { type: "stream_event", event: marker },
      { type: "tool_progress", content: marker },
    );
    assert.deepEqual(lines, []);
  });
});

describe("codexLogLines", () => {
  const log = (...events: AgentEvent[]) => events.flatMap((e) => codexLogLines(e));
  const completed = (item: Record<string, unknown>) => ({
    type: "item.completed",
    item: { id: "i", ...item },
  });

  it("reports the session, messages, turns and errors", () => {
    const lines = log(
      { type: "thread.started", thread_id: "t-1" },
      { type: "thread.started" },
      { type: "turn.started" },
      completed({ type: "reasoning", text: marker }),
      completed({ type: "todo_list", items: [{ text: marker }] }),
      completed({ type: "agent_message", text: "Working on it." }),
      completed({ type: "agent_message" }),
      completed({ type: "error", message: "bad thing" }),
      completed({ type: "error" }),
      { type: "item.updated", item: { id: "i", type: "agent_message", text: marker } },
      { type: "error", message: "stream error" },
      { type: "error" },
      { type: "turn.failed", error: { message: "You've hit your usage limit." } },
      { type: "turn.failed", error: {} },
      { type: "turn.failed" },
      { type: "turn.completed", usage: { input_tokens: 1 } },
      { type: "item.completed" },
      { type: "item.started", item: { type: "agent_message", text: marker } },
      { type: "mystery", text: marker },
    );
    assertNoMarker(lines);
    assert.deepEqual(lines, [
      "session started: t-1",
      "session started: (no id)",
      "Working on it.",
      "",
      "error: bad thing",
      "error: ",
      "error: stream error",
      "error: ",
      "turn failed: You've hit your usage limit.",
      "turn failed: ",
      "turn failed: ",
      `turn completed, tokens: 1 uncached input, — cache read, — cache write, — output`,
    ]);
  });

  it("names tool calls and outcomes without their content", () => {
    const command = {
      type: "command_execution",
      command: `curl ${marker}`,
      aggregated_output: marker,
    };
    const mcp = {
      type: "mcp_tool_call",
      server: "notion",
      tool: "fetch",
      arguments: { url: marker },
      result: { content: [marker] },
      error: { message: marker },
    };
    const lines = log(
      { type: "item.started", item: { ...command, status: "in_progress" } },
      completed({ ...command, status: "completed", exit_code: 0 }),
      completed({ ...command, status: "failed", exit_code: 1 }),
      completed({ ...command, status: "declined" }),
      completed({ ...command, status: "in_progress" }),
      completed({ type: "file_change", changes: [marker], status: "completed" }),
      completed({ type: "file_change", changes: [], status: "failed" }),
      { type: "item.started", item: { ...mcp, status: "in_progress" } },
      completed({ ...mcp, status: "completed" }),
      completed({ ...mcp, status: "failed" }),
      completed({ type: "mcp_tool_call" }),
      completed({ type: "collab_tool_call", tool: "spawn", status: "completed" }),
      completed({ type: "collab_tool_call", status: "failed" }),
      { type: "item.started", item: { type: "web_search", query: marker } },
      completed({ type: "web_search", query: marker, action: marker, results: marker }),
      completed({ ...command, status: marker }),
      completed({ ...command }),
      completed({ type: "file_change", status: "declined" }),
      completed({ type: "mcp_tool_call", server: "s", tool: "t", status: 3 }),
      completed({ type: "web_search", status: "failed" }),
    );
    assertNoMarker(lines);
    assert.deepEqual(lines, [
      "tool command",
      "tool command: ok (exit code 0)",
      "tool command: failed (exit code 1)",
      "tool command: declined",
      "tool command: in_progress",
      "tool file change: ok",
      "tool file change: failed",
      "tool notion.fetch",
      "tool notion.fetch: ok",
      "tool notion.fetch: failed",
      "tool (unknown).(unknown): done",
      "tool collab spawn: ok",
      "tool collab (unknown): failed",
      "tool web search",
      "tool web search: done",
      "tool command: done",
      "tool command: done",
      "tool file change: done",
      "tool s.t: done",
      "tool web search: done",
    ]);
  });

  it("adds the exit code only for commands", () => {
    const item = { type: "file_change", status: "completed", exit_code: 2 };
    const lines = log(completed(item));
    assert.deepEqual(lines, ["tool file change: ok"]);
  });
});

describe("every printed field goes through logText", () => {
  const injected = "text\r::error::injected";
  const state = newLogState();
  const cases: [string, string[]][] = [
    [
      "agent text",
      claudeLogLines(
        { type: "assistant", message: { content: [{ type: "text", text: injected }] } },
        state,
      ),
    ],
    ["result text", claudeLogLines({ type: "result", result: injected }, state)],
    ["errors entry", claudeLogLines({ type: "result", errors: [injected] }, state)],
    [
      "structured output",
      claudeLogLines({ type: "result", structured_output: { text: injected } }, state),
    ],
    [
      "Codex message",
      codexLogLines({
        type: "item.completed",
        item: { type: "agent_message", text: injected },
      }),
    ],
    ["Codex error", codexLogLines({ type: "error", message: injected })],
  ];
  for (const [name, lines] of cases) {
    it(`keeps an embedded \\r:: in the ${name} from starting a line`, () => {
      const sink = captureSink();
      for (const line of lines) {
        logText(sink, line);
      }
      for (const line of runnerLines(sink.text())) {
        assert.ok(line.startsWith(logPrefix), JSON.stringify(line));
      }
    });
  }
});
