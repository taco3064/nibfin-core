// The in-chat Dashboard view of the MCP server. gh-nibfin packages and publishes the view
// as one HTML file; the Worker holds no front end and only reads that file from the
// address of its deployment's setting and forwards it as the `ui://` resource (R9.37).
// The view is served only while its contract version equals the Worker's; otherwise the
// tools return text alone (R14.16). Nothing is stored: only Cloudflare's cache keeps the
// public file, for a short time, and no timer refreshes it (R1.15).
import { mcpAppUrlOf, type WorkerEnv } from "./config.ts";
import type { GitHubDeps } from "./github.ts";
import { counted, type Subrequests } from "./subrequests.ts";

/**
 * The version of the tool contract the view and this Worker share. It must equal
 * `contractVersion` in gh-nibfin's `dashboard/src/mcp-app/contract.ts`. It covers the
 * names, arguments and result fields of the tools the view calls (the list in
 * gh-nibfin's `docs/reference.md`, "The MCP App"): raise it whenever one of those
 * changes in a way an older view or Worker would misread.
 */
export const mcpAppContract = 1;

export const mcpAppUri = "ui://nibfin/dashboard";
export const mcpAppMime = "text/html;profile=mcp-app";

/** Seconds a successful fetch of the file stays in Cloudflare's cache. */
const cacheSeconds = 300;

export type McpAppRead =
  | { html: string; refused?: undefined }
  | { html?: undefined; refused: { code: string; message: string } };

const refuse = (code: string, message: string): McpAppRead => ({
  refused: { code, message },
});

/** The contract version the file's `<head>` declares; undefined when none is usable. */
function contractOf(html: string): number | undefined {
  const head = /<head[\s>][\s\S]*?<\/head\s*>/i.exec(html)?.[0] ?? "";
  for (const [tag] of head.matchAll(/<meta\b[^>]*>/gi)) {
    const attribute = (name: string) =>
      new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, "i")
        .exec(tag);
    const named = attribute("name");
    if ((named?.[1] ?? named?.[2] ?? named?.[3]) !== "nibfin-mcp-app-contract") {
      continue;
    }
    const content = attribute("content");
    const found = content?.[1] ?? content?.[2] ?? content?.[3] ?? "";
    return /^[1-9]\d{0,8}$/.test(found) ? Number(found) : undefined;
  }
  return undefined;
}

/**
 * The published view, or why it cannot be served. It never throws for a missing or bad
 * file: the fetch is anonymous, counts as one subrequest, and is not retried.
 */
export async function readMcpApp(
  deps: GitHubDeps,
  env: WorkerEnv,
  count: Subrequests,
): Promise<McpAppRead> {
  const url = mcpAppUrlOf(env);
  if (url === undefined) {
    return refuse("MCP_APP_NOT_CONFIGURED", "No in-chat view is configured");
  }
  let response: Response;
  try {
    // Only a success is cached; a failure is fetched again by the next request.
    response = await counted(deps, count).fetch(url, {
      method: "GET",
      cf: { cacheTtlByStatus: { "200-299": cacheSeconds, "300-599": -1 } },
    } as RequestInit);
  } catch {
    return refuse("MCP_APP_UNAVAILABLE", "The in-chat view could not be fetched");
  }
  if (response.status !== 200) {
    return refuse(
      "MCP_APP_UNAVAILABLE",
      `The in-chat view answered ${response.status}`,
    );
  }
  let html: string;
  try {
    html = await response.text();
  } catch {
    return refuse("MCP_APP_UNAVAILABLE", "The in-chat view could not be read");
  }
  const version = contractOf(html);
  if (version === undefined) {
    return refuse(
      "MCP_APP_CONTRACT_MISSING",
      "The in-chat view declares no usable contract version",
    );
  }
  if (version !== mcpAppContract) {
    return refuse(
      "MCP_APP_CONTRACT_MISMATCH",
      `The in-chat view speaks contract ${version}; the Worker's tools speak ` +
        `${mcpAppContract}`,
    );
  }
  return { html };
}
