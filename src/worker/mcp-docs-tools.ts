// The read-only MCP tools that search and read the public Nibfin docs (Proposal R14.24,
// R14.3). The model writes the answer; the Worker only returns the text (R1.16). The
// docs are public, so they need no sign-in and use no GitHub token or user (R14.32):
// `mcp.ts` answers every tool listed here to a request with no Authorization header.
import { docsPage, maxResults, queryWords, searchDocs } from "./docs-index.ts";
import { docsIndexOf, readDocs } from "./docs.ts";
import { WorkerError } from "./http.ts";
import { type DocsTool, inputs, toolResult } from "./mcp-tools.ts";
import { linesOf } from "./repo-reads.ts";

const maxQuery = 256;

const readOnly = { readOnlyHint: true };

/** How a model is to use the docs, told by both tools. */
const guidance = "For any question about how to use Nibfin, check the docs first, " +
  "answer from them and give the page URLs. When the docs describe something no tool " +
  "of this server offers, or differ from the tools, trust the tools actually " +
  "available and say so instead of guessing.";

export const docsTools: readonly DocsTool[] = [
  {
    definition: {
      name: "docs_search",
      title: "Search Nibfin docs",
      description: "Searches the public Nibfin documentation (the docs site). " +
        `Returns up to ${maxResults} sections, best first, each with its page title, ` +
        "heading, excerpt and URL with anchor. Read a whole page with `docs_read`. " +
        guidance,
      inputSchema: inputs({
        query: {
          type: "string",
          minLength: 1,
          description: `Words to search for, at most ${maxQuery} characters`,
        },
      }, ["query"]),
      annotations: readOnly,
    },
    check: ({ query }) =>
      query!.length > maxQuery || queryWords(query!).length === 0 ? "query" : undefined,
    run: async ({ deps, env, count }, _token, args) => {
      const docs = await readDocs(deps, env, count);
      const results = searchDocs(docsIndexOf(docs), args.query!);
      return toolResult({ query: args.query, results });
    },
  },
  {
    definition: {
      name: "docs_read",
      title: "Read Nibfin docs page",
      description: "Reads one page of the public Nibfin documentation as text: at " +
        "most 1,000 lines and 64 KiB an answer; continue at `next_start_line`. Find " +
        `pages with \`docs_search\`. ${guidance}`,
      inputSchema: inputs({
        path: {
          type: "string",
          minLength: 1,
          description: "A page URL or its path on the docs site, as `docs_search` " +
            "returns it",
        },
        start_line: {
          type: "integer",
          minimum: 1,
          description: "The first line, 1 without it",
        },
      }, ["path"]),
      annotations: readOnly,
    },
    run: async ({ deps, env, count }, _token, { path, start_line: start = 1 }) => {
      const docs = await readDocs(deps, env, count);
      const page = docsPage(docs.text, new URL(".", docs.url), path!);
      if (page === undefined) {
        const message = "No such page on the docs site; find pages with `docs_search`";
        throw new WorkerError(404, "DOCS_PAGE_NOT_FOUND", message);
      }
      const lines = page.content.split("\n");
      if (start > lines.length) {
        const message =
          `\`start_line\` is past the end: the page has ${lines.length} lines`;
        throw new WorkerError(400, "INVALID_ARGUMENT", message);
      }
      const { taken, cut } = linesOf(lines, start, lines.length);
      const end = start + taken.length - 1;
      return toolResult({
        url: page.url,
        title: page.title,
        start_line: start,
        end_line: end,
        total_lines: lines.length,
        content: taken.join("\n"),
        ...(cut ? { line_cut: true } : {}),
        ...(end < lines.length ? { next_start_line: end + 1 } : {}),
      });
    },
  },
];
