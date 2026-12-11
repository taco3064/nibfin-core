import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { describe, it } from "node:test";
import {
  assignablePairs,
  blockedByCycle,
  createdMismatch,
  dependencyOrder,
  edgeMismatch,
  missingSections,
  planIdOf,
  planLine,
  requiredSections,
  scopeMissing,
  unassigned,
} from "./publish-steps.ts";

const entry = (key: string, ...blockedBy: string[]) => ({ key, blockedBy });

describe("publish steps", () => {
  it("finds a cycle among the planned keys only", () => {
    assert.equal(blockedByCycle([entry("a", "b", "x/y#1"), entry("b")]), undefined);
    assert.deepEqual(
      blockedByCycle([entry("c", "a"), entry("a", "b"), entry("b", "a")]),
      ["a", "b", "a"]);
  });

  it("puts blockers first and keeps the order otherwise", () => {
    assert.deepEqual(
      dependencyOrder([entry("a", "c"), entry("b", "o/r#1"), entry("c")]),
      ["b", "c", "a"]);
  });

  it("judges a created Issue by title, body, state and planned Assignees", () => {
    const planned = { title: "T", body: "B" };
    const read = { ...planned, state: "open" };
    assert.equal(createdMismatch(read, planned), false);
    assert.equal(createdMismatch({ ...read, title: "t" }, planned), true);
    assert.equal(createdMismatch({ ...read, body: "b" }, planned), true);
    assert.equal(createdMismatch({ ...read, state: "closed" }, planned), true);
    assert.equal(createdMismatch(read, { ...planned, assignees: ["ann"] }), true);
    assert.equal(createdMismatch(
      { ...read, assignees: ["Ann"] }, { ...planned, assignees: ["ann"] }), false);
    assert.deepEqual(unassigned(["ann", "bo"], ["ANN"]), ["bo"]);
  });

  it("wants an edge in both directions", () => {
    assert.equal(edgeMismatch(["B"], ["a"], "A", "b"), undefined);
    assert.equal(edgeMismatch(["B"], undefined, "A", "b"), undefined);
    assert.match(edgeMismatch([], undefined, "A", "b")!, /Blocked by list lacks/);
    assert.match(edgeMismatch(["b"], [], "A", "b")!, /blocking list lacks/);
  });

  it("reads scope, assignable pairs and plan lines", () => {
    assert.equal(scopeMissing(["scope"]), false);
    assert.equal(scopeMissing(["shaped"]), true);
    assert.deepEqual(assignablePairs(["o/a"], ["x", "y"]),
      [{ repository: "o/a", login: "x" }, { repository: "o/a", login: "y" }]);
    assert.equal(planIdOf(`text\n\n${planLine("p-1")}\r\nmore`), "p-1");
    assert.equal(planIdOf("see Plan: p-1"), undefined);
    assert.equal(planIdOf("Plan: p-1 and more"), undefined);
  });

  it("finds a section by any heading level, ignoring case", () => {
    const body = requiredSections
      .map((name, at) => `${"#".repeat(at + 1)} ${name.toUpperCase()} ##`)
      .join("\ntext\n");
    assert.deepEqual(missingSections(body), []);
    assert.deepEqual(missingSections("Inputs\n#Inputs"), [...requiredSections]);
  });

  it("names the sections the Scope skill asks of an Issue body", async () => {
    const skill = await readFile(
      new URL("../../skills/scope/SKILL.md", import.meta.url), "utf8");
    const section = skill.split("### Issue body")[1].split("\n### ")[0];
    for (const name of requiredSections) {
      assert.ok(section.includes(`\n- ${name}:`), name);
    }
  });
});
