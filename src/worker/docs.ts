// The text of the public docs site for the MCP docs tools. gh-nibfin publishes it as one
// file, `llms-full.txt` (Proposal R9.77), and the Worker reads it from the address of its
// deployment's setting. It holds no site content of its own (R9.37): only Cloudflare's
// cache keeps the file, for a short time, and no timer refreshes it (R1.15).
import { docsUrlOf, type WorkerEnv } from "./config.ts";
import { buildIndex, type DocsIndex, hasPages } from "./docs-index.ts";
import type { GitHubDeps } from "./github.ts";
import { WorkerError } from "./http.ts";
import { counted, type Subrequests } from "./subrequests.ts";

/**
 * The largest file answered. Indexing and searching a larger one would not fit the about
 * 10 ms of CPU a Workers Free request may take, so raising this needs a new measurement.
 */
const docsMaxBytes = 320 * 1024;
/** Seconds a successful fetch of the file stays in Cloudflare's cache. */
const cacheSeconds = 300;

export interface Docs {
  /** The address the file was read from. */
  url: string;
  text: string;
}

const unavailable = (reason: string) =>
  new WorkerError(503, "DOCS_UNAVAILABLE", reason);

const tooLarge = () =>
  unavailable(`The docs file is larger than ${docsMaxBytes / 1024} KiB`);

/**
 * The published file, or `DOCS_UNAVAILABLE` saying why it cannot be read, never naming
 * its address. The fetch is anonymous, counts as one subrequest, and is not retried.
 */
export async function readDocs(
  deps: GitHubDeps,
  env: WorkerEnv,
  count: Subrequests,
): Promise<Docs> {
  const url = docsUrlOf(env);
  if (url === undefined) {
    throw unavailable("No docs address is configured");
  }
  let response: Response;
  try {
    // Only a success is cached; a failure is fetched again by the next call.
    response = await counted(deps, count).fetch(url, {
      method: "GET",
      cf: { cacheTtlByStatus: { "200-299": cacheSeconds, "300-599": -1 } },
    } as RequestInit);
  } catch {
    throw unavailable("The docs file could not be fetched");
  }
  if (response.status !== 200) {
    throw unavailable(`The docs file answered ${response.status}`);
  }
  // A length that is already too large spares reading the body.
  if (Number(response.headers.get("content-length")) > docsMaxBytes) {
    throw tooLarge();
  }
  let bytes: ArrayBuffer;
  try {
    bytes = await response.arrayBuffer();
  } catch {
    throw unavailable("The docs file could not be read");
  }
  if (bytes.byteLength > docsMaxBytes) {
    throw tooLarge();
  }
  const text = new TextDecoder().decode(bytes);
  if (!hasPages(text)) {
    throw unavailable("The docs file is not in the expected format");
  }
  return { url, text };
}

let last: (Docs & { index: DocsIndex }) | undefined;

/**
 * The search index of `docs`. The isolate keeps the latest one and reuses it only for
 * the same address and text; a lost isolate just builds it again.
 */
export function docsIndexOf({ url, text }: Docs): DocsIndex {
  if (last?.url !== url || last.text !== text) {
    // Replaced only once built, so an ended request leaves no half-built index.
    last = { url, text, index: buildIndex(text) };
  }
  return last.index;
}
