// The Claude Code plugins (`plugin/`, submitted to the plugin directory, its test-only
// staging copy, and `plugin-station/`, listed only in this repository's marketplace) are
// plain files that no code loads, so these checks keep what installing and submitting
// them needs.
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

test("the station plugin's manifest names and describes it", () => {
  const manifest = json("plugin-station/.claude-plugin/plugin.json");
  assert.equal(manifest.name, "nibfin-station");
  for (const field of ["description", "author", "version", "license"]) {
    assert.ok(manifest[field], `plugin.json needs ${field}`);
  }
});

test("users' marketplace lists both plugins, and the test one only its own", () => {
  const sources = (path: string) =>
    (json(path).plugins as Array<{ source: string }>).map(({ source }) => source);
  assert.deepEqual(
    sources(".claude-plugin/marketplace.json"), ["./plugin", "./plugin-station"]);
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

test("the station skill exists only in the station plugin", () => {
  const skill = "skills/station/SKILL.md";
  assert.ok(entries("plugin-station").includes(skill));
  for (const folder of ["plugin", "plugin-staging"]) {
    assert.ok(!entries(folder).includes(skill), folder);
  }
});

// The plugin directory refuses a plugin that installs or runs its publisher's own tool,
// or that steers users to another plugin that does. A station is added in the user's own
// terminal, so the plugin may name and link that step of the website's Get started page.
const stationStep =
  /"Add a station" step|<https:\/\/nibfin\.com\/quick-start\/#4-add-a-station>/g;

test("the submitted plugin runs no gh command and only links the station step", () => {
  const files = entries("plugin").filter((name) =>
    !name.endsWith(".png") && lstatSync(join(root, "plugin", name)).isFile());
  for (const file of files) {
    const text = read(join("plugin", file));
    assert.doesNotMatch(text, /\bgh\s+(extension|nibfin)\b/, file);
    // Also covers the station plugin's name and folder.
    assert.doesNotMatch(text.replace(stationStep, ""), /station/i, file);
  }
});

test("no plugin folder holds a symlink", () => {
  for (const folder of ["plugin", "plugin-staging", "plugin-station"]) {
    for (const entry of entries(folder)) {
      assert.ok(!lstatSync(join(root, folder, entry)).isSymbolicLink(), entry);
    }
  }
});

test("the plugin's README has at least 40 words outside code blocks", () => {
  const prose = read("plugin/README.md").replace(/^```[\s\S]*?^```/gm, "");
  assert.ok(prose.split(/\s+/).filter((word) => /\w/.test(word)).length >= 40);
});
