// Read-only views of one repository for planning in a chat (Proposal R14.18): its tree,
// its files and a search of its code, read with the signed-in user's own GitHub token
// (R14.1). What is read is only answered: the Worker stores and logs none of it (R2.12).
// A 404 means GitHub shows the user no such thing and is not retried (R4.39).
import {
  call,
  CallFailed,
  type GitHubDeps,
  record,
  unavailable,
} from "./github.ts";
import { repoAccess } from "./github-user.ts";
import { WorkerError } from "./http.ts";

const treePage = 1000;
const directoryLimit = 1000;
const lineCap = 1000;
const byteCap = 64 * 1024;
export const searchPage = 50;
/** GitHub answers at most 1,000 results of a search. */
export const searchPages = 1000 / searchPage;

export const notFound = () => new WorkerError(
  404, "NOT_FOUND", "No such repository, path or ref, or you cannot see it");

const invalid = (message: string) => new WorkerError(400, "INVALID_ARGUMENT", message);

const noAnswer = (what: string) =>
  new WorkerError(502, "GITHUB_UNAVAILABLE", `GitHub returned no ${what}`);

/**
 * `path` percent-encoded segment by segment. An empty, `.` or `..` segment is refused,
 * as the URL parser would resolve it into another GitHub API path.
 */
function encodedPath(path: string): string {
  const segments = path.split("/");
  if (segments.some((segment) => ["", ".", ".."].includes(segment))) {
    throw invalid("`path` must be a path inside the repository, without `.` or `..`");
  }
  return segments.map(encodeURIComponent).join("/");
}

function encodedRef(ref: string): string {
  if (ref === "." || ref === "..") {
    throw invalid("`ref` must be a branch, tag or commit");
  }
  return encodeURIComponent(ref);
}

async function read(
  deps: GitHubDeps,
  token: string,
  path: string,
  what: string,
): Promise<unknown> {
  let answer;
  try {
    answer = await call(deps, { method: "GET", path, auth: token }, true);
  } catch (error) {
    throw unavailable(what, error);
  }
  if (answer.status === 404) {
    throw notFound();
  }
  return answer.data;
}

const contents = (
  deps: GitHubDeps,
  token: string,
  repo: string,
  path: string,
  ref: string | undefined,
) => {
  const query = ref === undefined ? "" : `?ref=${encodedRef(ref)}`;
  const url = `/repos/${repo}/contents/${encodedPath(path)}${query}`;
  return read(deps, token, url, "Reading the contents");
};

interface Entry {
  path: string;
  type: string;
  size?: number;
}

/** The kinds of a Git tree entry, named as the contents of a directory name them. */
const treeTypes: Record<string, string> =
  { blob: "file", tree: "dir", commit: "submodule" };

function entry(found: unknown): Entry {
  const { path, type, size } = record(found);
  const kind = String(type);
  return {
    path: String(path),
    type: treeTypes[kind] ?? kind,
    ...(typeof size === "number" && kind !== "dir" ? { size } : {}),
  };
}

const cutNote = {
  truncated: true,
  note: "GitHub cut this list; call again with `path` for each directory.",
};

function paged(found: unknown[], page: number, truncated: boolean): object {
  const entries = found.map(entry)
    .sort((a, b) => (a.path < b.path ? -1 : Number(a.path > b.path)));
  return {
    entries: entries.slice((page - 1) * treePage, page * treePage),
    page,
    ...(entries.length > page * treePage ? { next_page: page + 1 } : {}),
    ...(truncated ? cutNote : {}),
  };
}

async function gitTree(
  deps: GitHubDeps,
  token: string,
  repo: string,
  tree: string,
): Promise<{ sha: unknown; entries: unknown[]; truncated: boolean }> {
  const url = `/repos/${repo}/git/trees/${tree}`;
  const { sha, tree: entries, truncated } =
    record(await read(deps, token, url, "Reading the tree"));
  if (!Array.isArray(entries)) {
    throw noAnswer("tree");
  }
  return { sha, entries, truncated: truncated === true };
}

/** The files of `repo` at `ref`, or of the directory `path`, a page at a time. */
export async function repoTree(
  deps: GitHubDeps,
  token: string,
  repo: string,
  { ref, path, page = 1 }: { ref?: string; path?: string; page?: number },
): Promise<object> {
  if (path !== undefined) {
    const found = await contents(deps, token, repo, path, ref);
    if (!Array.isArray(found)) {
      const message = "`path` is not a directory; read a file with `repo_read`";
      throw new WorkerError(400, "NOT_A_DIRECTORY", message);
    }
    return paged(found, page, found.length >= directoryLimit);
  }
  let branch = ref;
  if (branch === undefined) {
    const access = await repoAccess(deps, token, repo);
    if (access === undefined) {
      throw notFound();
    }
    branch = access.defaultBranch;
  }
  const all = await gitTree(deps, token, repo, `${encodedRef(branch)}?recursive=1`);
  if (!all.truncated) {
    return paged(all.entries, page, false);
  }
  const root = await gitTree(deps, token, repo, encodedRef(String(all.sha)));
  return paged(root.entries, page, true);
}

/** The bytes of a file as text, or undefined for one that is not text. */
function textOf(base64: string): string | undefined {
  const bytes = Uint8Array.from(atob(base64.replaceAll("\n", "")),
    (char) => char.charCodeAt(0));
  if (bytes.includes(0)) {
    return undefined;
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

/**
 * The lines from `start` to `end` (1-based, both included) that fit in one answer. A
 * first line too long on its own is cut at a character boundary.
 */
export function linesOf(lines: string[], start: number, end: number) {
  const encoder = new TextEncoder();
  const taken: string[] = [];
  let size = 0;
  for (const line of lines.slice(start - 1, Math.min(end, start - 1 + lineCap))) {
    const bytes = encoder.encode(line);
    size += bytes.length + (taken.length === 0 ? 0 : 1);
    if (size > byteCap) {
      if (taken.length === 0) {
        const part = new TextDecoder().decode(bytes.subarray(0, byteCap),
          { stream: true });
        return { taken: [part], cut: true };
      }
      break;
    }
    taken.push(line);
  }
  return { taken, cut: false };
}

/** A text file of `repo`, or a range of its lines. */
export async function repoRead(
  deps: GitHubDeps,
  token: string,
  repo: string,
  { path, ref, start_line: start = 1, end_line: end }:
    { path: string; ref?: string; start_line?: number; end_line?: number },
): Promise<object> {
  if (end !== undefined && end < start) {
    throw invalid("`end_line` is before `start_line`");
  }
  const found = await contents(deps, token, repo, path, ref);
  const { type, encoding, content, size, sha } = record(found);
  if (Array.isArray(found) || type !== "file") {
    const message = "`path` is not a file; list a directory with `repo_tree`";
    throw new WorkerError(400, "NOT_A_FILE", message);
  }
  if (encoding !== "base64" || typeof content !== "string") {
    const message = `The file is too large to read: ${String(size)} bytes, over 1 MB`;
    throw new WorkerError(413, "FILE_TOO_LARGE", message, { size });
  }
  const text = textOf(content);
  if (text === undefined) {
    throw new WorkerError(415, "BINARY_FILE", "The file is not UTF-8 text");
  }
  const lines = text.split("\n");
  // The text after the last newline is a line only when there is some.
  if (lines.at(-1) === "") {
    lines.pop();
  }
  if (start > Math.max(lines.length, 1)) {
    throw invalid(`\`start_line\` is past the end: the file has ${lines.length} lines`);
  }
  const last = Math.min(end ?? lines.length, lines.length);
  const { taken, cut } = linesOf(lines, start, last);
  const shownEnd = start + taken.length - 1;
  return {
    path,
    ref: ref ?? null,
    sha,
    start_line: start,
    end_line: shownEnd,
    total_lines: lines.length,
    content: taken.join("\n"),
    ...(cut ? { line_cut: true } : {}),
    ...(shownEnd < last ? { next_start_line: shownEnd + 1 } : {}),
  };
}

/**
 * Refuses a search text that could reach past its one repository: a qualifier naming
 * another one, or an unclosed quote that would swallow the qualifier added to it.
 */
export function requireConfined(query: string): void {
  if (/\b(repo|org|user):/i.test(query)) {
    throw invalid("`query` must not hold `repo:`, `org:` or `user:`; `repo` names " +
      "the one repository searched");
  }
  const unescaped = query.replaceAll(/\\./g, "");
  if (unescaped.includes("\\") || unescaped.split("\"").length % 2 === 0) {
    throw invalid("`query` must close its quotes and not end in `\\`");
  }
}

/** Told with an empty or incomplete search answer: it proves nothing about the code. */
const uncertainNote = "GitHub's search may have missed code, for example in a " +
  "repository it has not indexed yet, so this answer does not prove the code is " +
  "absent. `repo_tree` and `repo_read` read the files directly.";

/** A search of the code of `repo`'s default branch. */
export async function codeSearch(
  deps: GitHubDeps,
  token: string,
  repo: string,
  { query, page = 1 }: { query: string; page?: number },
): Promise<object> {
  const operators = query.split(/\s+/).filter((word) => /^(AND|OR|NOT)$/.test(word));
  if (query.length > 256 || operators.length > 5) {
    throw invalid("`query` is at most 256 characters with five AND, OR or NOT");
  }
  requireConfined(query);
  const search = new URLSearchParams({
    q: `${query} repo:${repo}`,
    per_page: String(searchPage),
    page: String(page),
  });
  let answer;
  try {
    answer = await call(deps, {
      method: "GET",
      path: `/search/code?${search.toString()}`,
      auth: token,
      accept: "application/vnd.github.text-match+json",
    }, true);
  } catch (error) {
    if (error instanceof CallFailed && error.status === 422) {
      const message = "GitHub did not accept the search: the query is invalid, or " +
        "there is no such repository you can see";
      throw new WorkerError(400, "QUERY_INVALID", message);
    }
    throw unavailable("Searching the code", error);
  }
  if (answer.status === 404) {
    throw notFound();
  }
  const { total_count: total, incomplete_results: incomplete, items } =
    record(answer.data);
  if (typeof total !== "number" || !Array.isArray(items)) {
    throw noAnswer("search results");
  }
  const wanted = repo.toLowerCase();
  // Boolean operators could widen a search, so only this repository's results count.
  const own = items.map(record).filter((item) =>
    String(record(item.repository).full_name).toLowerCase() === wanted);
  return {
    total_count: total,
    incomplete_results: incomplete === true,
    items: own.map(({ path, sha, text_matches: matches }) => ({
      path,
      sha,
      fragments: (Array.isArray(matches) ? matches : [])
        .map((match) => record(match).fragment),
    })),
    page,
    ...(page < searchPages && page * searchPage < total ? { next_page: page + 1 } : {}),
    // A complete later page can be empty only because the matches ended before it.
    ...(incomplete === true || total === 0 || (page === 1 && own.length === 0)
      ? { note: uncertainNote }
      : {}),
  };
}
