// The read-only MCP tools for planning in a chat as Scope does (Proposal R14.18, R3.1,
// R14.3): the planning guide, and a repository's code and Issues, read with the
// signed-in user's own GitHub token (R14.1). They change nothing.
import { issueSearch } from "./issue-search.ts";
import { type Arguments, inputs, type Tool, toolResult } from "./mcp-tools.ts";
import { repository } from "./repo-name.ts";
import { codeSearch, repoRead, repoTree, searchPages } from "./repo-reads.ts";
import { scopeGuide } from "./scope-guide.ts";

type Property = NonNullable<Parameters<typeof inputs>[0]>[string];

const text = (description: string): Property =>
  ({ type: "string", minLength: 1, description });
const number = (description: string, maximum?: number): Property =>
  ({ type: "integer", minimum: 1, maximum, description });

const repo = text("OWNER/REPO, or github.com/OWNER/REPO");
const ref = text("A branch, tag or commit; the default branch without it");

const readOnly = { readOnlyHint: true };

export const repoTools: readonly Tool[] = [
  {
    definition: {
      name: "scope_guide",
      title: "Read planning guide",
      description: "How to plan work into Issues in this chat: the Scope skill, the " +
        "Shape Investigation section, the Proposal writing rules and the chat steps. " +
        "Read it before planning.",
      inputSchema: inputs(),
      annotations: readOnly,
    },
    // A bundle without the guide rejects like any tool that fails.
    run: () => new Promise((resolve) => resolve(toolResult(scopeGuide()))),
  },
  {
    definition: {
      name: "repo_tree",
      title: "List repository files",
      description: "Lists a repository's files, or with `path` one directory, 1,000 " +
        "entries a page; call again with `page: next_page`. When GitHub cuts a large " +
        "tree (`truncated`), list directory by directory with `path`.",
      inputSchema: inputs({
        repo,
        ref,
        path: text("A directory to list"),
        page: number("The page, 1 without it"),
      }, ["repo"]),
      annotations: readOnly,
    },
    run: async ({ deps }, token, args) =>
      toolResult(await repoTree(deps, token, repository(args.repo!), args)),
  },
  {
    definition: {
      name: "repo_read",
      title: "Read repository file",
      description: "Reads a text file of a repository, or a range of its lines: at " +
        "most 1,000 lines and 64 KiB an answer; continue at `next_start_line`. Files " +
        "over 1 MB and binary files are refused.",
      inputSchema: inputs({
        repo,
        path: text("The file"),
        ref,
        start_line: number("The first line, 1 without it"),
        end_line: number("The last line, included"),
      }, ["repo", "path"]),
      annotations: readOnly,
    },
    run: async ({ deps }, token, args: Arguments) => toolResult(await repoRead(
      deps, token, repository(args.repo!), { ...args, path: args.path! })),
  },
  {
    definition: {
      name: "code_search",
      title: "Search code",
      description: "Searches the code of one repository: only its default branch and " +
        "files under 384 KB (read branch code with `repo_read` and `ref`). Answers " +
        "paths with matched fragments, 50 a page, at most 1,000 results. GitHub " +
        "allows 10 searches a minute.",
      inputSchema: inputs({
        repo,
        query: text("At least one search term, at most 256 characters; no `repo:`, " +
          "`org:` or `user:`"),
        page: number("The page, 1 without it", searchPages),
      }, ["repo", "query"]),
      annotations: readOnly,
    },
    run: async ({ deps }, token, args) => toolResult(await codeSearch(
      deps, token, repository(args.repo!), { ...args, query: args.query! })),
  },
  {
    definition: {
      name: "issue_search",
      title: "Search Issues",
      description: "Lists a repository's Issues, newest first, or those matching " +
        "`query` (at most 1,000), 50 a page, each with labels, Assignees and native " +
        "Blocked by; call again with `cursor: next_cursor`. A `*_complete: false` " +
        "marks a cut list. Pull requests are not listed.",
      inputSchema: inputs({
        repo,
        state: {
          type: "string",
          pattern: "^(open|closed|all)$",
          description: "open, closed or all, which is the default",
        },
        labels: text("Label names, separated by commas"),
        query: text("Text to search the Issues for"),
        cursor: text("The `next_cursor` of the page before"),
      }, ["repo"]),
      annotations: readOnly,
    },
    run: async ({ deps }, token, args) =>
      toolResult(await issueSearch(deps, token, repository(args.repo!), args)),
  },
];
