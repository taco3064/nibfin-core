// The Claude Code plugin in `plugin/` and its test-only staging copy are plain files
// that no code loads, so these checks keep what installing and submitting them needs.
import assert from "node:assert/strict";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";

const root = join(import.meta.dirname, "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");
const json = (path: string) => JSON.parse(read(path)) as Record<string, unknown>;

/** Every entry under `path`, as paths relative to it. */
function entries(path: string): string[] {
  const top = join(root, path);
  return readdirSync(top, { recursive: true, withFileTypes: true })
    .map((entry) => relative(top, join(entry.parentPath, entry.name)))
    .sort();
}

/** The URL of the one MCP server `path` configures, held to the directory's form. */
function serverUrl(path: string): string {
  const { mcpServers } = json(path) as
    { mcpServers: Record<string, { type: string; url: string }> };
  assert.deepEqual(Object.keys(mcpServers), ["nibfin"]);
  const { type, url } = mcpServers.nibfin;
  assert.equal(type, "http");
  assert.ok(!url.includes("${"), "the directory refuses a variable in the URL");
  assert.equal(new URL(url).protocol, "https:");
  return url;
}

test("each plugin configures one fixed https server of its own", () => {
  assert.notEqual(serverUrl("plugin/.mcp.json"), serverUrl("plugin-staging/.mcp.json"));
});

test("the submitted plugin's manifest has what the directory asks", () => {
  const manifest = json("plugin/.claude-plugin/plugin.json");
  assert.equal(manifest.name, "nibfin");
  for (const field of ["description", "author", "version", "license"]) {
    assert.ok(manifest[field], `plugin.json needs ${field}`);
  }
});

test("users' marketplace lists only the plugin, and the test one only its own", () => {
  const sources = (path: string) =>
    (json(path).plugins as Array<{ source: string }>).map(({ source }) => source);
  assert.deepEqual(sources(".claude-plugin/marketplace.json"), ["./plugin"]);
  assert.deepEqual(sources("plugin-staging/.claude-plugin/marketplace.json"), ["./"]);
});

test("the staging copy has the same skills as the plugin", () => {
  const files = entries("plugin/skills");
  assert.deepEqual(entries("plugin-staging/skills"), files);
  for (const file of files.filter((name) => name.endsWith(".md"))) {
    assert.equal(
      read(join("plugin-staging/skills", file)), read(join("plugin/skills", file)), file);
  }
});

test("neither plugin folder holds a symlink", () => {
  for (const folder of ["plugin", "plugin-staging"]) {
    for (const entry of entries(folder)) {
      assert.ok(!lstatSync(join(root, folder, entry)).isSymbolicLink(), entry);
    }
  }
});

test("the plugin's README has at least 40 words outside code blocks", () => {
  const prose = read("plugin/README.md").replace(/^```[\s\S]*?^```/gm, "");
  assert.ok(prose.split(/\s+/).filter((word) => /\w/.test(word)).length >= 40);
});
