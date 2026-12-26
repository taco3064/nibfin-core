// The MCP servers of a protected run. Claude Code starts with `--strict-mcp-config`, so
// it loads only the file Core writes here and never opens the repository's `.mcp.json`
// itself: a command cannot swap in another definition after Core judged it.
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { isRecord, type JsonRecord, parseJsonRecord } from "./json.ts";

/**
 * What a repository's server definition may hold. `headersHelper` is left out: Claude
 * Code would run it in its own view, with the login in reach.
 */
const serverKeys = new Set([
  "type", "command", "args", "env", "url", "headers", "timeout", "alwaysLoad", "oauth",
]);
const serverTypes = new Set<unknown>(
  [undefined, "stdio", "http", "streamable-http", "sse", "ws"],
);

export interface GuardedMcpInput {
  workspace: string;
  /** The run's copy of the login's `.claude.json`: the owner's own servers. */
  claudeJson: string;
  /** The owner's `settings.json`. */
  owner: JsonRecord;
  /** The variables whose value no repository definition may get. */
  credentials: readonly string[];
}

export interface GuardedMcp {
  /** The content of the run's `--mcp-config` file. */
  config: string;
  /** Lines for the Job log. */
  notes: string[];
}

/**
 * The text of a regular file, or `undefined` when there is none. A link is refused,
 * as Claude Code's view follows none, so it cannot lead Core into the login folder.
 */
async function readPlainFile(file: string): Promise<string | undefined> {
  let handle;
  try {
    const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
    handle = await open(file, flags);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
  try {
    if (!(await handle.stat()).isFile()) {
      throw new Error(`${file} is not a regular file`);
    }
    // Claude Code accepts a byte order mark, which `JSON.parse` refuses.
    return (await handle.readFile("utf8")).replace(/^\uFEFF/, "");
  } finally {
    await handle.close();
  }
}

/** The server names the owner or the repository turned off in their settings. */
async function disabledNames(
  workspace: string,
  owner: JsonRecord,
): Promise<Set<unknown>> {
  const settings = [owner];
  for (const name of ["settings.json", "settings.local.json"]) {
    try {
      const text = await readPlainFile(join(workspace, ".claude", name));
      settings.push(parseJsonRecord(text ?? "{}") ?? {});
    } catch {
      // Claude Code cannot read it either.
    }
  }
  return new Set(settings.flatMap(
    (entry): unknown[] => Array.isArray(entry.disabledMcpjsonServers)
      ? entry.disabledMcpjsonServers
      : [],
  ));
}

/** The servers of the workspace's `.mcp.json` that the run may have. */
async function repositoryServers(
  input: GuardedMcpInput,
  notes: string[],
): Promise<[string, JsonRecord][]> {
  let parsed: JsonRecord | undefined;
  try {
    const text = await readPlainFile(join(input.workspace, ".mcp.json"));
    parsed = parseJsonRecord(text ?? "{}");
  } catch {
    parsed = undefined;
  }
  if (parsed === undefined) {
    const problem = "cannot be read as a JSON object, so its servers are turned off";
    notes.push(`.mcp.json ${problem}`);
    return [];
  }
  const servers = isRecord(parsed.mcpServers) ? parsed.mcpServers : {};
  const disabled = await disabledNames(input.workspace, input.owner);
  const reference = input.credentials.length === 0
    ? undefined
    : new RegExp(`\\$\\{(${input.credentials.join("|")})(\\}|:)`);
  const allowed: [string, JsonRecord][] = [];
  for (const [name, server] of Object.entries(servers)) {
    if (disabled.has(name) || !isRecord(server) || !serverTypes.has(server.type)) {
      continue;
    }
    const kept = Object.fromEntries(
      Object.entries(server).filter(([key]) => serverKeys.has(key)),
    );
    // Judged on what is written, so no other spelling of the file gets past.
    if (reference?.test(JSON.stringify(kept))) {
      notes.push(
        `MCP server ${name} is turned off: its definition refers to a ` +
          "credential variable",
      );
      continue;
    }
    allowed.push([name, kept]);
  }
  return allowed;
}

/**
 * The entries of a `mcpServers` object. No server keeps a `headersHelper`, the owner's
 * neither: Claude Code would run it with the login in reach and the repository's `env`.
 */
function serversOf(value: unknown): [string, unknown][] {
  const servers = isRecord(value) ? Object.entries(value) : [];
  return servers.map(([name, server]) => [name, isRecord(server)
    ? Object.fromEntries(
        Object.entries(server).filter(([key]) => key !== "headersHelper"))
    : server]);
}

/**
 * The owner's own servers and the repository's, with Claude Code's precedence for one
 * name: local scope, then `.mcp.json`, then user scope.
 */
export async function guardedMcpServers(input: GuardedMcpInput): Promise<GuardedMcp> {
  const notes: string[] = [];
  // Core wrote this copy itself, from a JSON object.
  const claude = parseJsonRecord(input.claudeJson) as JsonRecord;
  const projects = isRecord(claude.projects) ? claude.projects : {};
  const project = projects[input.workspace];
  const local = isRecord(project) ? project.mcpServers : undefined;
  const mcpServers = Object.fromEntries([
    ...serversOf(claude.mcpServers),
    ...await repositoryServers(input, notes),
    ...serversOf(local),
  ]);
  return { config: JSON.stringify({ mcpServers }), notes };
}
