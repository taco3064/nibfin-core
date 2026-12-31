import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  claudeCodeStep,
  collaboratorsOnlyReminder,
  firstStationSteps,
  pluginPage,
  userOnlyStep,
} from "./user-steps.ts";

/** A rule id after "Proposal ", or anywhere inside parentheses. */
const citation = /Proposal R\d+\.\d+|\([^()]*\bR\d+\.\d+[^()]*\)/;

describe("claudeCodeStep", () => {
  it("names Claude Code and the plugin, and quotes the sentence", () => {
    const text = claudeCodeStep(
      { what: "Creating a repository", say: "Create repo x.", maintenancePr: false });
    assert.match(text, /own Claude Code with the Nibfin MCP plugin installed/);
    assert.ok(text.includes('"Create repo x."'));
    assert.ok(text.indexOf(`(${pluginPage})`) < text.indexOf("Say to it"));
    assert.match(text, /If it is not installed yet/);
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
    const text = firstStationSteps("acme", false).join("\n");
    const order = ["https://cli.github.com", "gh auth login",
      "gh extension install taco3064/gh-nibfin", "gh nibfin station add claude",
      "gh nibfin init"].map((part) => text.indexOf(part));
    assert.ok(order.every((at) => at >= 0));
    assert.deepEqual(order, [...order].sort((a, b) => a - b));
    assert.ok(text.includes("acme"));
    assert.doesNotMatch(text, citation);
    assert.doesNotMatch(text, /template|nibfin-station/i);
  });

  it("says first what a station needs, and leaves out init once registered", () => {
    const [needs, ...steps] = firstStationSteps("acme", true);
    assert.match(needs, /stays on, with `gh` and Podman/);
    assert.match(needs,
      /sign in to Claude and then authorize the Nibfin App a second time/);
    assert.match(needs, /Both are separate from the sign-in of this connector/);
    assert.doesNotMatch(steps.join("\n"), /gh nibfin init/);
    assert.match(steps.join("\n"),
      /: open https:\/\/podman\.io\/docs\/installation\./);
  });

  it("creates the Podman machine after installing Podman, before the station", () => {
    for (const registered of [false, true]) {
      const steps = firstStationSteps("acme", registered);
      const at = (part: string) => steps.findIndex((step) => step.includes(part));
      const machine = at("`podman machine init`");
      assert.equal(machine, at("https://podman.io/docs/installation") + 1);
      assert.ok(machine < at("gh nibfin station add claude"));
      assert.match(steps[machine], /needed on Windows and macOS only; skip it on Linux/);
    }
  });
});

describe("collaboratorsOnlyReminder", () => {
  it("names the setting and who sets it, without telling its state", () => {
    const text = collaboratorsOnlyReminder();
    assert.match(text, /Settings: Issues → Creation allowed by: Collaborators only/);
    assert.match(text, /An admin of the repository sets this once/);
    assert.match(text, /cannot tell whether it is already set/);
    assert.doesNotMatch(text, /https:|OWNER/);
    assert.doesNotMatch(text, citation);
  });

  it("links the settings page of a given repository", () => {
    assert.ok(collaboratorsOnlyReminder("acme/app")
      .endsWith(" https://github.com/acme/app/settings"));
  });
});
