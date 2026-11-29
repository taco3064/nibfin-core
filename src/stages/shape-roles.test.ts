import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { checkResult, ResultCheckError, resultInstructions } from "./result.ts";
import {
  defaultChoiceResult,
  parseAuthorResult,
  parseChoiceResult,
  parseValidatorResult,
  shapeChoiceRole,
} from "./shape-roles.ts";

const origin = "Origin: https://github.com/acme/app/issues/3";
const currentBody = `Body.\n${origin}`;
const edge = "https://github.com/acme/app/issues/9";

function invalid(run: () => unknown, pattern: RegExp) {
  assert.throws(run, (error: unknown) => {
    assert.ok(error instanceof ResultCheckError);
    assert.match(error.reason, pattern);
    return true;
  });
}

describe("parseAuthorResult", () => {
  it("reads a ready Shape without surrounding blank space and CRLF", () => {
    assert.deepEqual(parseAuthorResult({ outcome: "ready", shape: "\n## Goal\r\nX\n" }), {
      outcome: "ready",
      shape: "## Goal\nX",
    });
    assert.deepEqual(parseAuthorResult({ outcome: "blocked", reason: "R", shape: "" }), {
      outcome: "blocked",
      reason: "R",
    });
  });

  it("rejects a marker, a missing Shape and a Shape on blocked", () => {
    invalid(
      () => parseAuthorResult({ outcome: "ready", shape: "<!-- nibfin:shape -->\nX" }),
      /must not start with a nibfin marker/,
    );
    invalid(() => parseAuthorResult({ outcome: "ready" }), /shape is required/);
    invalid(
      () => parseAuthorResult({ outcome: "blocked", reason: "R", shape: "X" }),
      /shape is not used by outcome "blocked"/,
    );
  });
});

describe("parseValidatorResult", () => {
  it("reads each outcome", () => {
    const empty = { findings: [], reason: "" };
    assert.deepEqual(parseValidatorResult({ outcome: "approved", ...empty }), {
      outcome: "approved",
    });
    const findings = { outcome: "changes-required", findings: ["F"] };
    assert.deepEqual(parseValidatorResult(findings), findings);
    assert.deepEqual(parseValidatorResult({ outcome: "blocked", reason: "R" }), {
      outcome: "blocked",
      reason: "R",
    });
  });

  it("rejects missing or blank findings", () => {
    invalid(
      () => parseValidatorResult({ outcome: "changes-required", findings: [] }),
      /findings is required/,
    );
    invalid(
      () => parseValidatorResult({ outcome: "changes-required", findings: [" "] }),
      /findings must be a non-empty list of non-empty strings/,
    );
  });
});

describe("parseChoiceResult", () => {
  const amend = { outcome: "amend", changeSummary: "Changed." };

  it("tells the agent notApplied is always present", () => {
    const instructions = resultInstructions(shapeChoiceRole.result);
    assert.match(instructions, /The `notApplied` key is always present/);
    assert.match(instructions, /an empty list means there is none/);
  });

  it("reads notApplied and blockedBy given as [], null or not at all as []", () => {
    for (const empty of [[], null, undefined]) {
      const value = { ...amend, notApplied: empty, blockedBy: empty };
      assert.deepEqual(parseChoiceResult(value, currentBody), {
        outcome: "amend",
        body: null,
        blockedBy: [],
        changeSummary: "Changed.",
        notApplied: [],
      });
    }
  });

  it("leaves the body as it is for an empty or blank body", () => {
    for (const body of ["", "  \n", null]) {
      const result = parseChoiceResult({ ...amend, body }, currentBody);
      assert.equal(result.outcome === "amend" && result.body, null);
    }
  });

  it("reads a new body, edges and parts Core does not apply", () => {
    const value = {
      ...amend,
      body: `New.\n${origin}`,
      blockedBy: [edge],
      notApplied: ["Add the label."],
    };
    assert.deepEqual(parseChoiceResult(value, currentBody), {
      outcome: "amend",
      body: `New.\n${origin}`,
      blockedBy: [edge],
      changeSummary: "Changed.",
      notApplied: ["Add the label."],
    });
    const blocked = { outcome: "blocked", reason: "R" };
    assert.deepEqual(parseChoiceResult(blocked, currentBody), {
      outcome: "blocked",
      reason: "R",
    });
  });

  it("rejects a dropped origin line, a blank notApplied item or no summary", () => {
    invalid(
      () => parseChoiceResult({ ...amend, body: "New." }, currentBody),
      /keep every Origin: line/,
    );
    invalid(
      () => parseChoiceResult({ ...amend, notApplied: [" "] }, currentBody),
      /notApplied must be a list of non-empty strings/,
    );
    invalid(
      () => parseChoiceResult({ outcome: "amend" }, currentBody),
      /changeSummary is required/,
    );
  });

  it("accepts the scripted default", () => {
    checkResult(shapeChoiceRole.result, defaultChoiceResult);
    const result = parseChoiceResult(defaultChoiceResult, currentBody);
    assert.deepEqual(result, {
      outcome: "amend",
      body: null,
      blockedBy: [],
      changeSummary: "The scripted run leaves the Issue as it is.",
      notApplied: [],
    });
  });
});
