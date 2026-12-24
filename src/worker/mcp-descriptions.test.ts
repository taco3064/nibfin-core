// What the MCP tools tell a user cites no rule id of Nibfin's own Proposal: a user
// cannot look one up, and in their project it collides with their own rule ids.
// The file also checks that every tool has a unique display title, given both at the top
// level and in its annotations, and a read-only or destructive hint.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import "./fake-cloudflare.test.ts";
import { body, call, harness } from "./fake-mcp.test.ts";

/** A rule id after "Proposal ", or anywhere inside parentheses. */
const citation = /Proposal R\d+\.\d+|\([^()]*\bR\d+\.\d+[^()]*\)/;

/** Every `description` string of a tool or its input schema, nested ones included. */
function descriptions(value: unknown): string[] {
  if (typeof value !== "object" || value === null) {
    return [];
  }
  return Object.entries(value).flatMap(([key, item]) =>
    key === "description" && typeof item === "string" ? [item] : descriptions(item));
}

describe("MCP tool descriptions", () => {
  it("cite no rule id", async () => {
    const h = harness();
    const answer = await h.send("/mcp",
      { method: "POST", body: JSON.stringify(call("tools/list")) });
    const { result } = await body(answer) as
      { result: { tools: Array<{ name: string }> } };
    assert.ok(result.tools.length > 0);
    for (const tool of result.tools) {
      for (const text of descriptions(tool)) {
        assert.doesNotMatch(text, citation, tool.name);
      }
    }
  });

  it("name the further changes of the tools that make them", async () => {
    const h = harness();
    const answer = await h.send("/mcp",
      { method: "POST", body: JSON.stringify(call("tools/list")) });
    const { result } = await body(answer) as
      { result: { tools: Array<{ name: string; description: string }> } };
    const event = [/repository_dispatch event nibfin-proposal-updated/,
      /every repository of the project/];
    for (const [name, patterns] of [
      ["init", [/new push dismisses earlier approvals/,
        /conversations must be resolved before merging/]],
      ["host_remove_provider", [/waits for running jobs/, /removes its service/,
        /deletes the host's keys/, /hosting connections/, /relay/,
        /resource limit and autostart entry/, /provider's login stays/,
        /gh nibfin station add claude/]],
      ["proposal_edit", event],
      ["import_proposal", [...event, /only staged/]],
    ] as const) {
      const found = result.tools.find((tool) => tool.name === name)!;
      for (const pattern of patterns) {
        assert.match(found.description, pattern, name);
      }
    }
  });

  it("give every tool a unique title and a hint, without a rule id", async () => {
    const h = harness();
    const answer = await h.send("/mcp",
      { method: "POST", body: JSON.stringify(call("tools/list")) });
    const { result } = await body(answer) as { result: { tools: Array<{
      name: string;
      title?: unknown;
      annotations?: {
        title?: unknown;
        readOnlyHint?: unknown;
        destructiveHint?: unknown;
      };
    }>; }; };
    const seen = new Map<string, string>();
    for (const tool of result.tools) {
      const { title, annotations } = tool;
      assert.ok(typeof title === "string" && title.trim() !== "",
        `${tool.name} has no title`);
      assert.doesNotMatch(title, citation, tool.name);
      assert.equal(seen.get(title), undefined,
        `${tool.name} repeats the title "${title}" of ${seen.get(title)}`);
      seen.set(title, tool.name);
      assert.equal(annotations?.title, title,
        `${tool.name} does not repeat its title in its annotations`);
      assert.ok(typeof annotations?.readOnlyHint === "boolean" ||
        typeof annotations?.destructiveHint === "boolean",
      `${tool.name} has neither readOnlyHint nor destructiveHint`);
    }
  });

  it("would catch each way of citing one, but not the id format", () => {
    for (const text of [
      "see Proposal R7.11",
      "(`models`, Proposal R7.11)",
      "(`skills` in the file; R7.6)",
      "run resume (R9.55).",
    ]) {
      assert.match(text, citation);
    }
    assert.doesNotMatch("Rule ids, such as R5.12; not together with `sections`",
      citation);
  });
});
