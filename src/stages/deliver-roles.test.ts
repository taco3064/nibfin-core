import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  acceptorRole,
  parseAcceptorResult,
  parseWriterResult,
  writerRole,
} from "./deliver-roles.ts";
import { ResultCheckError, resultInstructions } from "./result.ts";

function invalid(run: () => unknown, pattern: RegExp) {
  assert.throws(run, (error: unknown) => {
    assert.ok(error instanceof ResultCheckError);
    assert.match(error.reason, pattern);
    return true;
  });
}

describe("Deliver roles", () => {
  it("runs the Writer writable and the Acceptor read-only", () => {
    assert.deepEqual(
      [writerRole.skill, writerRole.readOnly, acceptorRole.skill, acceptorRole.readOnly],
      ["deliver", false, "accept", true],
    );
    assert.match(resultInstructions(writerRole.result), /- "done": no other field/);
    assert.match(resultInstructions(acceptorRole.result), /- "defects": `defects`/);
  });

  it("parses the Writer's result", () => {
    assert.deepEqual(parseWriterResult({ outcome: "done" }), { outcome: "done" });
    assert.deepEqual(parseWriterResult({ outcome: "done", reason: "" }), {
      outcome: "done",
    });
    assert.deepEqual(parseWriterResult({ outcome: "blocked", reason: "r" }), {
      outcome: "blocked",
      reason: "r",
    });
    invalid(() => parseWriterResult({ outcome: "blocked" }), /reason is required/);
    invalid(() => parseWriterResult({ outcome: "pass" }), /outcome/);
    invalid(
      () => parseWriterResult({ outcome: "done", reason: "x" }),
      /reason is not used by outcome "done"/,
    );
  });

  it("parses a Writer's report that the Shape is wrong", () => {
    assert.match(
      resultInstructions(writerRole.result),
      /For shape-wrong, the exact conflicting Shape/,
    );
    assert.deepEqual(parseWriterResult({ outcome: "shape-wrong", reason: "Clause 2" }), {
      outcome: "shape-wrong",
      reason: "Clause 2",
    });
    for (const reason of [undefined, "", "  "]) {
      invalid(
        () => parseWriterResult({ outcome: "shape-wrong", reason }),
        /reason is required for outcome "shape-wrong"/,
      );
    }
    invalid(
      () => parseWriterResult({ outcome: "shape-wrong", reason: 3 }),
      /reason must be a string/,
    );
  });

  it("parses the Acceptor's result", () => {
    assert.deepEqual(parseAcceptorResult({ outcome: "pass", defects: [] }), {
      outcome: "pass",
    });
    assert.deepEqual(parseAcceptorResult({ outcome: "defects", defects: ["a", "b"] }), {
      outcome: "defects",
      defects: ["a", "b"],
    });
    assert.deepEqual(parseAcceptorResult({ outcome: "blocked", reason: "no evidence" }), {
      outcome: "blocked",
      reason: "no evidence",
    });
    for (const defects of [[], undefined]) {
      invalid(
        () => parseAcceptorResult({ outcome: "defects", defects }),
        /defects is required/,
      );
    }
    invalid(
      () => parseAcceptorResult({ outcome: "defects", defects: [" "] }),
      /defects must be a non-empty list/,
    );
    for (const defects of [[1], "a"]) {
      invalid(
        () => parseAcceptorResult({ outcome: "defects", defects }),
        /defects must be a list of strings/,
      );
    }
  });
});
