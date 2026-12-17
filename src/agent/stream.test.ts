import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  claudeResult,
  claudeSession,
  claudeStructured,
  claudeUsageLimit,
  isClaudeLoginSignal,
} from "./stream.ts";

describe("isClaudeLoginSignal", () => {
  it("detects authentication_failed on an assistant message", () => {
    const event = { type: "assistant", error: "authentication_failed" };
    assert.equal(isClaudeLoginSignal(event), true);
  });

  it("detects authentication_failed on a system/api_retry message", () => {
    const event = {
      type: "system",
      subtype: "api_retry",
      error: "authentication_failed",
    };
    assert.equal(isClaudeLoginSignal(event), true);
  });

  it("ignores other errors and other message types", () => {
    assert.equal(isClaudeLoginSignal({ type: "assistant", error: "rate_limit" }), false);
    assert.equal(isClaudeLoginSignal({ type: "assistant" }), false);
    const init = { type: "system", subtype: "init", error: "authentication_failed" };
    assert.equal(isClaudeLoginSignal(init), false);
    const user = { type: "user", error: "authentication_failed" };
    assert.equal(isClaudeLoginSignal(user), false);
  });
});

describe("claudeResult", () => {
  it("returns the result text of a successful result message", () => {
    const event = { type: "result", subtype: "success", is_error: false, result: "done" };
    assert.equal(claudeResult(event), "done");
  });

  it("ignores error results, non-result messages and missing text", () => {
    assert.equal(
      claudeResult({ type: "result", is_error: true, result: "x" }),
      undefined,
    );
    assert.equal(claudeResult({ type: "assistant", result: "x" }), undefined);
    assert.equal(claudeResult({ type: "result" }), undefined);
  });
});

describe("claudeUsageLimit", () => {
  const event = (info: unknown) => ({ type: "rate_limit_event", rate_limit_info: info });
  // 2026-11-24T18:00:00Z
  const resetsAt = 1795543200;

  it("reports a rejection with its type and reset time in UTC", () => {
    const info = { status: "rejected", rateLimitType: "five_hour", resetsAt };
    assert.deepEqual(claudeUsageLimit(event(info)), {
      rejected: true,
      type: "five_hour",
      reset: "2026-11-24T18:00:00Z",
    });
  });

  it("reports allowed and allowed_warning as not rejected", () => {
    const allowed = { status: "allowed", rateLimitType: "seven_day", resetsAt };
    assert.deepEqual(claudeUsageLimit(event(allowed)), {
      rejected: false,
      type: "seven_day",
      reset: "2026-11-24T18:00:00Z",
    });
    const warning = event({ status: "allowed_warning" });
    assert.deepEqual(claudeUsageLimit(warning), { rejected: false });
  });

  it("leaves out a missing or malformed reset time and type", () => {
    assert.deepEqual(claudeUsageLimit(event({ status: "rejected" })), {
      rejected: true,
    });
    for (const bad of [1.5, "1795543200", 1e300, 9e15, Number.NaN]) {
      const info = { status: "rejected", resetsAt: bad, rateLimitType: "Five hour!" };
      assert.deepEqual(claudeUsageLimit(event(info)), { rejected: true });
    }
  });

  it("ignores other events", () => {
    assert.equal(claudeUsageLimit({ type: "rate_limit_event" }), undefined);
    assert.equal(claudeUsageLimit(event("rejected")), undefined);
    const other = { type: "system", rate_limit_info: { status: "rejected" } };
    assert.equal(claudeUsageLimit(other), undefined);
  });
});

describe("claudeStructured", () => {
  it("reads the structured output of a successful result", () => {
    const event = { type: "result", is_error: false, structured_output: { a: 1 } };
    assert.deepEqual(claudeStructured(event), { value: { a: 1 }, exhausted: false });
    assert.deepEqual(claudeStructured({ type: "result" }), {
      value: undefined,
      exhausted: false,
    });
  });

  it("reads no value from an error result and marks exhausted retries", () => {
    const event = {
      type: "result",
      subtype: "error_max_structured_output_retries",
      is_error: true,
      structured_output: { a: 1 },
    };
    assert.deepEqual(claudeStructured(event), { value: undefined, exhausted: true });
  });

  it("ignores other events", () => {
    const other = { type: "assistant", structured_output: 1 };
    assert.equal(claudeStructured(other), undefined);
  });
});

describe("session ids", () => {
  it("reads Claude Code's session id from init and result events", () => {
    const init = { type: "system", subtype: "init", session_id: "s-1" };
    assert.equal(claudeSession(init), "s-1");
    assert.equal(claudeSession({ type: "result", session_id: "s-2" }), "s-2");
    const other = { type: "system", subtype: "api_retry", session_id: "x" };
    assert.equal(claudeSession(other), undefined);
    assert.equal(claudeSession({ type: "assistant", session_id: "x" }), undefined);
  });
});
