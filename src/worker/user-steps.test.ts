import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { claudeCodeStep, firstStationSteps, userOnlyStep } from "./user-steps.ts";

/** A rule id after "Proposal ", or anywhere inside parentheses. */
const citation = /Proposal R\d+\.\d+|\([^()]*\bR\d+\.\d+[^()]*\)/;

describe("claudeCodeStep", () => {
  it("names Claude Code and the plugin, and quotes the sentence", () => {
    const text = claudeCodeStep(
      { what: "Creating a repository", say: "Create repo x.", maintenancePr: false });
    assert.match(text, /own Claude Code with the Nibfin MCP plugin installed/);
    assert.ok(text.includes('"Create repo x."'));
    assert.doesNotMatch(text, /maintenance/);
  });

  it("adds the maintenance pull request when asked", () => {
    const text = claudeCodeStep(
      { what: "A change", say: "Do it.", maintenancePr: true });
    assert.match(text, /maintenance pull request that you review and merge/);
  });
});

describe("userOnlyStep", () => {
  it("holds the link or the backticked command", () => {
    assert.match(userOnlyStep({ what: "a", link: "https://x.test" }),
      /open https:\/\/x\.test\./);
    assert.match(userOnlyStep({ what: "a", command: "gh auth login" }),
      /run `gh auth login` in your own terminal on your machine/);
  });
});

describe("firstStationSteps", () => {
  it("gives the steps in order, with no rule id, template or station plugin", () => {
    const text = firstStationSteps("acme").join("\n");
    const order = ["https://cli.github.com", "gh auth login",
      "gh extension install taco3064/gh-nibfin", "gh nibfin station add claude",
      "gh nibfin init"].map((part) => text.indexOf(part));
    assert.ok(order.every((at) => at >= 0));
    assert.deepEqual(order, [...order].sort((a, b) => a - b));
    assert.ok(text.includes("acme"));
    assert.doesNotMatch(text, citation);
    assert.doesNotMatch(text, /template|nibfin-station/i);
  });
});
