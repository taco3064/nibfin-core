import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { readRulesLine, rulesLineProblem } from "./rules-line.ts";

const known = new Map([
  ["R1.1", { deleted: false }],
  ["R1.2", { deleted: false }],
  ["R2.1", { deleted: true }],
]);

describe("the Proposal rules line", () => {
  it("reads ids and none, with either line ending", () => {
    assert.deepEqual(readRulesLine("a\nProposal rules: R1.1, R12.34\nb"),
      { kind: "ok", ids: ["R1.1", "R12.34"] });
    assert.deepEqual(readRulesLine("a\r\nProposal rules: none\r\n"),
      { kind: "ok", ids: [] });
    assert.equal(rulesLineProblem("Proposal rules: R1.1, R1.2", known), undefined);
    assert.equal(rulesLineProblem("Proposal rules: none", new Map()), undefined);
  });

  it("refuses a missing or repeated line", () => {
    assert.match(rulesLineProblem("  Proposal rules: none")!, /lacks the line/);
    assert.match(rulesLineProblem("Proposal rules: none\nProposal rules: none")!,
      /more than one/);
  });

  it("refuses a malformed line", () => {
    for (const line of [
      "Proposal rules: R1.1-R1.3",
      "Proposal rules: R1.1,R1.2",
      "Proposal rules: R1.1, R1.1",
      "Proposal rules:",
      "Proposal rules: §1",
    ]) {
      assert.match(rulesLineProblem(line, known)!, /has a malformed line/);
    }
  });

  it("refuses an unknown or deleted id only with the rules", () => {
    const line = "Proposal rules: R1.1, R9.9";
    assert.equal(rulesLineProblem(line), undefined);
    assert.equal(rulesLineProblem(line, known),
      "the line names R9.9, which the Proposal does not have");
    assert.equal(rulesLineProblem("Proposal rules: R2.1", known, "it"),
      "the line names R2.1, which it marks as deleted");
  });
});
