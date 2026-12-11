import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AgentEvent } from "./stream.ts";
import {
  claudeUsageCollector,
  codexUsageCollector,
  type RunUsage,
  type UsageCollector,
} from "./usage.ts";

function collect(
  collector: UsageCollector,
  events: AgentEvent[],
  previous?: RunUsage,
): RunUsage {
  for (const event of events) {
    collector.add(event);
  }
  return collector.usage(previous);
}

const counts = (
  uncachedInput: number,
  cacheRead: number,
  cacheWrite: number,
  output: number,
) => ({ uncachedInput, cacheRead, cacheWrite, output });

const init = { type: "system", subtype: "init", model: "claude-opus" };
const usageOf = (input: number, read: number, write: number, output: number) => ({
  input_tokens: input,
  cache_read_input_tokens: read,
  cache_creation_input_tokens: write,
  output_tokens: output,
});
const model = (input: number, read: number, write: number, output: number) => ({
  inputTokens: input,
  cacheReadInputTokens: read,
  cacheCreationInputTokens: write,
  outputTokens: output,
  costUSD: 1.5,
});
const step = (id: string, usage: unknown) => ({
  type: "assistant",
  message: { id, model: "claude-opus", content: [], usage },
});
const success = {
  type: "result",
  subtype: "success",
  is_error: false,
  usage: usageOf(1, 1, 1, 1),
  modelUsage: {
    "claude-opus": model(10, 200, 30, 40),
    "claude-haiku": model(1, 2, 3, 4),
  },
};
const crashed = {
  type: "result",
  subtype: "error_during_execution",
  is_error: true,
  usage: usageOf(0, 0, 0, 0),
  modelUsage: { "claude-opus": model(0, 0, 0, 0) },
};
const steps = [
  init,
  step("m1", usageOf(5, 6, 7, 1)),
  step("m1", usageOf(5, 6, 7, 1)),
  step("m2", usageOf(1, 20, 0, 1)),
];
const perStep = [{ model: "claude-opus", ...counts(6, 26, 7, 2) }];

describe("claudeUsageCollector", () => {
  const read = (events: AgentEvent[], previous?: RunUsage) =>
    collect(claudeUsageCollector("opus"), events, previous);

  it("takes the final report's modelUsage, which covers sub agents", () => {
    assert.deepEqual(read([...steps, success]), {
      models: [
        { model: "claude-opus", ...counts(10, 200, 30, 40) },
        { model: "claude-haiku", ...counts(1, 2, 3, 4) },
      ],
      partial: false,
    });
  });

  it("takes the earlier run off a resumed session's total", () => {
    const first = read([success]);
    const total = {
      ...success,
      modelUsage: {
        "claude-opus": model(15, 250, 30, 41),
        "claude-haiku": model(1, 2, 3, 4),
        "claude-new": model(1, 0, 0, 1),
      },
    };
    assert.deepEqual(read([total], first).models, [
      { model: "claude-opus", ...counts(5, 50, 0, 1) },
      { model: "claude-new", ...counts(1, 0, 0, 1) },
    ]);
  });

  it("keeps a resumed run that used nothing more as zeros", () => {
    const first = read([success]);
    assert.deepEqual(read([success], first).models, [
      { model: "claude-opus", ...counts(0, 0, 0, 0) },
      { model: "claude-haiku", ...counts(0, 0, 0, 0) },
    ]);
  });

  it("counts the steps of a run without a result, each message once", () => {
    assert.deepEqual(read(steps), { models: perStep, partial: true });
  });

  it("counts the steps of a crashed session with a zeroed result", () => {
    assert.deepEqual(read([...steps, crashed]), { models: perStep, partial: true });
    // A resumed run's steps are its own: nothing is taken off.
    assert.deepEqual(read([...steps, crashed], read([success])).models, perStep);
  });

  it("records an error without any tokens as zeros", () => {
    assert.deepEqual(read([init, crashed]), {
      models: [{ model: "claude-opus", ...counts(0, 0, 0, 0) }],
      partial: false,
    });
    const bare = { type: "result", is_error: true, usage: usageOf(0, 0, 0, 0) };
    assert.deepEqual(read([bare]), {
      models: [{ model: "opus", ...counts(0, 0, 0, 0) }],
      partial: false,
    });
  });

  it("leaves a count the CLI did not report absent", () => {
    const result = {
      type: "result",
      modelUsage: { "bad name": { inputTokens: 3, outputTokens: -1 }, other: 1 },
    };
    assert.deepEqual(read([result]).models, [{ model: "unknown", uncachedInput: 3 }]);
    assert.deepEqual(read([{ type: "result" }]), {
      models: [{ model: "opus" }],
      partial: false,
    });
  });

  it("names the run's model when the stream gave no counts", () => {
    const events = [{ type: "assistant", message: { content: [] } }];
    assert.deepEqual(collect(claudeUsageCollector(undefined), events), {
      models: [{ model: "unknown" }],
      partial: true,
    });
  });
});

describe("codexUsageCollector", () => {
  const started = { type: "turn.started" };
  const completed = (usage: unknown) => ({ type: "turn.completed", usage });
  const full = {
    input_tokens: 100,
    cached_input_tokens: 80,
    output_tokens: 9,
    reasoning_output_tokens: 5,
  };

  it("sums the turns, with the cached input taken out of the input", () => {
    const events = [
      { type: "thread.started", thread_id: "t" },
      started,
      completed(full),
      started,
      completed({ ...full, cache_write_input_tokens: 2 }),
    ];
    assert.deepEqual(collect(codexUsageCollector("gpt-x"), events), {
      models: [{ model: "gpt-x", ...counts(40, 160, 2, 18) }],
      partial: false,
    });
  });

  it("reports no cache write the event does not carry", () => {
    const usage = collect(codexUsageCollector(undefined), [completed(full)]);
    assert.deepEqual(usage.models, [
      { model: "default", uncachedInput: 20, cacheRead: 80, output: 9 },
    ]);
  });

  it("is partial for an unfinished turn or no turn at all", () => {
    const events = [started, completed(full), started, { type: "turn.failed" }];
    assert.equal(collect(codexUsageCollector("gpt-x"), events).partial, true);
    assert.deepEqual(collect(codexUsageCollector("gpt-x"), []), {
      models: [{ model: "gpt-x" }],
      partial: true,
    });
    const odd = collect(codexUsageCollector("gpt-x"), [completed(null)]);
    assert.deepEqual(odd.models, [{ model: "gpt-x" }]);
  });
});
