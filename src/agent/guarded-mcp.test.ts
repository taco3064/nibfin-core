import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { guardedMcpServers, type GuardedMcpInput } from "./guarded-mcp.ts";

const root = await mkdtemp(join(tmpdir(), "guarded-mcp-"));
after(() => rm(root, { recursive: true, force: true }));

let count = 0;
const folder = async () => {
  const dir = join(root, `t${count += 1}`);
  await mkdir(dir, { recursive: true });
  return dir;
};

async function write(file: string, text: string) {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, text);
}

const off = (name: string) =>
  `MCP server ${name} is turned off: its definition refers to a credential variable`;
const unreadable =
  ".mcp.json cannot be read as a JSON object, so its servers are turned off";

async function run(workspace: string, input: Partial<GuardedMcpInput> = {}) {
  const result = await guardedMcpServers({
    workspace, claudeJson: "{}", owner: {}, credentials: ["KEY", "TOKEN"], ...input,
  });
  const config = JSON.parse(result.config) as { mcpServers: Record<string, unknown> };
  return { servers: config.mcpServers, notes: result.notes };
}

/** A workspace whose `.mcp.json` holds `servers`. */
async function repository(servers: unknown, prefix = "") {
  const workspace = await folder();
  const text = JSON.stringify({ mcpServers: servers });
  await write(join(workspace, ".mcp.json"), `${prefix}${text}`);
  return workspace;
}

describe("guardedMcpServers", () => {
  it("has none without any file", async () => {
    assert.deepEqual(await run(await folder()), { servers: {}, notes: [] });
    assert.deepEqual(await run(await repository(1)), { servers: {}, notes: [] });
  });

  it("turns off every spelling of a reference to a credential", async () => {
    const workspace = await repository({
      args: { command: "x", args: ["${KEY}"] },
      fallback: { type: "http", url: "http://h/${TOKEN:-none}" },
      header: { type: "sse", url: "u", headers: { A: "Bearer ${KEY}" } },
      plain: { command: "x", args: ["${KEYS}", "$KEY"] },
    });
    assert.deepEqual(await run(workspace), {
      servers: { plain: { command: "x", args: ["${KEYS}", "$KEY"] } },
      notes: [off("args"), off("fallback"), off("header")],
    });
    // An escaped spelling is the same reference once read.
    await write(join(workspace, ".mcp.json"),
      "{\"mcpServers\":{\"a\":{\"command\":\"\\u0024{KEY}\"}}}");
    assert.deepEqual(await run(workspace), { servers: {}, notes: [off("a")] });
    assert.deepEqual(Object.keys((await run(workspace, { credentials: [] })).servers),
      ["a"]);
  });

  it("reads a file that starts with a byte order mark", async () => {
    const workspace = await repository(
      { a: { command: "${KEY}" }, b: { command: "x" } }, "\uFEFF");
    assert.deepEqual(await run(workspace), {
      servers: { b: { command: "x" } }, notes: [off("a")],
    });
  });

  it("turns off every repository server of a file it cannot read", async () => {
    const claudeJson = JSON.stringify({ mcpServers: { own: { command: "o" } } });
    const expected = { servers: { own: { command: "o" } }, notes: [unreadable] };
    const broken = await folder();
    await write(join(broken, ".mcp.json"), "{");
    const directory = await folder();
    await mkdir(join(directory, ".mcp.json"));
    const linked = await folder();
    const real = { mcpServers: { a: { command: "x" } } };
    await write(join(linked, "real.json"), JSON.stringify(real));
    await symlink("real.json", join(linked, ".mcp.json"));
    const pipe = await folder();
    execFileSync("mkfifo", [join(pipe, ".mcp.json")]);
    for (const workspace of [broken, directory, linked, pipe]) {
      assert.deepEqual(await run(workspace, { claudeJson }), expected);
    }
  });

  it("keeps only the known parts of a repository server", async () => {
    const workspace = await repository({
      helper: { type: "http", url: "u", headersHelper: "cat login", other: 1 },
      sdk: { type: "sdk" },
      odd: 5,
    });
    assert.deepEqual(await run(workspace), {
      servers: { helper: { type: "http", url: "u" } }, notes: [],
    });
  });

  it("leaves no server a headers helper, the owner's neither", async () => {
    const server = { type: "http", url: "u", headersHelper: "run" };
    const workspace = await folder();
    const claudeJson = JSON.stringify({
      mcpServers: { a: server, odd: 5 },
      projects: { [workspace]: { mcpServers: { b: server } } },
    });
    assert.deepEqual((await run(workspace, { claudeJson })).servers, {
      a: { type: "http", url: "u" }, odd: 5, b: { type: "http", url: "u" },
    });
  });

  it("leaves out the servers turned off in settings", async () => {
    const server = { command: "x" };
    const workspace = await repository(
      { a: server, b: server, c: server, d: server });
    const claude = join(workspace, ".claude");
    await write(join(claude, "settings.json"), "{\"disabledMcpjsonServers\":[\"b\"]}");
    await write(join(claude, "settings.local.json"), "not JSON");
    const owner = { disabledMcpjsonServers: ["a"] };
    assert.deepEqual(Object.keys((await run(workspace, { owner })).servers), ["c", "d"]);
    await rm(join(claude, "settings.local.json"));
    await mkdir(join(claude, "settings.local.json"));
    assert.deepEqual(Object.keys((await run(workspace)).servers), ["a", "c", "d"]);
  });

  it("gives one name to the local server, then the repository's", async () => {
    const workspace = await repository({
      a: { command: "repository" }, b: { command: "repository" },
    });
    const claudeJson = JSON.stringify({
      mcpServers: { a: { command: "user" }, c: { command: "${KEY}" } },
      projects: { [workspace]: { mcpServers: { b: { command: "local" } } } },
    });
    assert.deepEqual((await run(workspace, { claudeJson })).servers, {
      a: { command: "repository" },
      b: { command: "local" },
      c: { command: "${KEY}" },
    });
  });
});
