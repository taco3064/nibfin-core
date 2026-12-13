import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { withoutHiddenData } from "./hidden-data.ts";

/** An HTML comment of `length` characters in all. */
const comment = (length: number) => `<!--${"x".repeat(length - 7)}-->`;

describe("withoutHiddenData", () => {
  it("drops the data block of a usage comment and keeps its marker and table", () => {
    const data = `<!-- usage-data:${"QUJD".repeat(800)} -->`;
    const table = "| stage | tokens |\n| --- | --- |";
    const text = `<!-- nibfin:usage -->\n${data}\n${table}`;
    assert.equal(withoutHiddenData(text),
      `<!-- nibfin:usage -->\n<!-- removed: ${data.length} characters -->\n${table}`);
  });

  it("keeps the short markers", () => {
    const text = [
      "<!-- nibfin:shape -->",
      "<!-- nibfin:delivered -->",
      `<!-- nibfin:verify-${"a".repeat(40)} -->`,
      "<!-- nibfin-plus:run 123 -->",
    ].join("\n");
    assert.equal(withoutHiddenData(text), text);
  });

  it("keeps a comment of 200 characters and drops one of 201", () => {
    assert.equal(withoutHiddenData(comment(200)), comment(200));
    assert.equal(withoutHiddenData(`a ${comment(201)} b`),
      "a <!-- removed: 201 characters --> b");
  });

  it("drops each long comment, across lines", () => {
    const lines = `<!--\n${"line\n".repeat(50)}-->`;
    const text = `a${lines}b<!-- c -->d${comment(300)}e`;
    assert.equal(withoutHiddenData(text),
      `a<!-- removed: ${lines.length} characters -->b<!-- c -->d` +
      "<!-- removed: 300 characters -->e");
  });

  it("leaves a comment that is never closed", () => {
    const text = `a <!-- ${"x".repeat(300)} <!-- y`;
    assert.equal(withoutHiddenData(text), text);
  });

  it("changes nothing the second time", () => {
    const once = withoutHiddenData(`a${comment(500)}b<!-- open`);
    assert.equal(withoutHiddenData(once), once);
  });
});
