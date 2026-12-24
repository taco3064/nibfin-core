// The open Issues that only the signed-in user can do, for the person view (Proposal
// R14.38). Nibfin never runs them: they have no `scope`, and either open Issues wait for
// them through GitHub's native Blocked by, or their body has the sections of a manual
// Issue (R3.75). They are read with the user's token (R14.1) in one request, and nothing
// is stored (R2.12).
import { manualSections, missingSections } from "../github/publish-steps.ts";
import { type GitHubDeps, record, textOf } from "./github.ts";
import { nodesOf, readIssues, repoOf } from "./issue-search.ts";
import type { NibfinRepo } from "./nibfin-repos.ts";
import { type OpError, unread } from "./view-errors.ts";

// Only GitHub's advanced search knows `is:blocking`: the plain `ISSUE` search finds
// nothing for it, without an error. In `IssueDependenciesSummary`, `blockedBy` and
// `blocking` count open Issues only, unlike the `total` fields.
const manualQuery = `query($search: String!) {
  search(type: ISSUE_ADVANCED, query: $search, first: 100) {
    issueCount pageInfo { hasNextPage endCursor }
    nodes {
      ... on Issue {
        number title url state body
        repository { nameWithOwner }
        labels(first: 100) { nodes { name } }
        assignees(first: 100) { nodes { login } }
        issueDependenciesSummary { blockedBy blocking }
      }
    }
  }
}`;

/** Labels of the Issues that Nibfin runs or has delivered. */
const excluded = ["scope", "request", "delivered"];

export interface ManualIssue {
  repo: string;
  number: number;
  title: string;
  url: string;
  labels: string[];
  pause: boolean;
  pending: boolean;
  openBlockers: number;
  /** How many open Issues wait for this one. */
  blocking: number;
  /** Can be done now: no open blocker, `pending` or `pause`. */
  ready: boolean;
}

export interface ManualRead {
  /** Null when not read; an empty list says that there is none. */
  manualIssues: ManualIssue[] | null;
  manualIssuesError?: OpError;
  /** GitHub has more candidates than were read. */
  manualIssuesTruncated: boolean;
}

const lower = (text: unknown) => textOf(text).toLowerCase();

/**
 * The entry of a search result, or none. The search only proposes candidates and its
 * index can be behind, so every condition is checked again. The body is only checked
 * for its headings and is not part of the entry.
 */
function entryOf(
  node: Record<string, unknown>,
  login: string,
  repos: ReadonlySet<string>,
): ManualIssue | undefined {
  if (node.state !== "OPEN" || !repos.has(repoOf(node).toLowerCase())) {
    return undefined;
  }
  const assigned = nodesOf(node.assignees)
    .some((assignee) => lower(assignee.login) === login.toLowerCase());
  const labels = nodesOf(node.labels).map((label) => textOf(label.name));
  const names = labels.map((name) => name.toLowerCase());
  if (!assigned || excluded.some((name) => names.includes(name))) {
    return undefined;
  }
  const summary = record(node.issueDependenciesSummary);
  const blocking = Number(summary.blocking);
  const openBlockers = Number(summary.blockedBy);
  if (blocking <= 0 &&
    missingSections(textOf(node.body), manualSections).length > 0) {
    return undefined;
  }
  const pause = names.includes("pause");
  const pending = names.includes("pending");
  return {
    repo: repoOf(node),
    number: Number(node.number),
    title: textOf(node.title),
    url: textOf(node.url),
    labels,
    pause,
    pending,
    openBlockers,
    blocking,
    ready: openBlockers === 0 && !pause && !pending,
  };
}

/** Ready ones first, then those more Issues wait for, then by repository and number. */
const inOrder = (a: ManualIssue, b: ManualIssue) =>
  Number(b.ready) - Number(a.ready) || b.blocking - a.blocking ||
  a.repo.toLowerCase().localeCompare(b.repo.toLowerCase()) || a.number - b.number;

/**
 * The manual Issues of `login` in the repositories they use Nibfin in. Without that
 * list they cannot be limited to it, so they are not read.
 */
export async function manualIssuesOf(
  deps: GitHubDeps,
  token: string,
  login: string,
  { nibfinRepos, nibfinReposError }: {
    nibfinRepos: readonly Pick<NibfinRepo, "repo">[] | null;
    nibfinReposError?: OpError;
  },
): Promise<ManualRead> {
  const failed = (error: OpError) => ({
    manualIssues: null,
    manualIssuesError: error,
    manualIssuesTruncated: false,
  });
  if (nibfinRepos === null) {
    return failed(nibfinReposError!);
  }
  // No Issue can qualify without a repository.
  if (nibfinRepos.length === 0) {
    return { manualIssues: [], manualIssuesTruncated: false };
  }
  // One section title finds the candidates written as a manual Issue.
  const search = `is:issue is:open assignee:${login} ` +
    excluded.map((name) => `-label:${name} `).join("") +
    `(is:blocking OR "${manualSections[1]}" in:body)`;
  try {
    const found = await readIssues(
      deps, token, { query: manualQuery, variables: { search } });
    const repos = new Set(nibfinRepos.map(({ repo }) => repo.toLowerCase()));
    const manualIssues = found.nodes
      .flatMap((node) => entryOf(node, login, repos) ?? [])
      .sort(inOrder);
    return { manualIssues, manualIssuesTruncated: found.hasNextPage };
  } catch (error) {
    return failed(unread(error));
  }
}

/** One line counting the manual Issues, or none when they were not read. */
export function manualLine(
  { manualIssues, manualIssuesTruncated }: ManualRead,
): string[] {
  if (manualIssues === null) {
    return [];
  }
  const ready = manualIssues.filter((issue) => issue.ready).length;
  const more = manualIssuesTruncated ? " (more may exist)" : "";
  return [
    `Manual Issues, which only you can do: ${ready} can be done now, ` +
      `${manualIssues.length - ready} waiting${more}.`,
  ];
}
