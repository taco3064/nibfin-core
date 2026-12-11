// The Issues of one repository with their labels, Assignees and native Blocked by, for
// planning in a chat (Proposal R14.18), read with the signed-in user's own GitHub token
// (R14.1). One GraphQL call answers a page; REST would take one more call per Issue for
// its blockers, more than a Workers request may make. Nothing read is stored (R2.12).
// The MCP views read their pages of Issues with the same `readIssues`.
import { call, type GitHubDeps, record, unavailable } from "./github.ts";
import { WorkerError } from "./http.ts";
import { notFound, requireConfined } from "./repo-reads.ts";

const pageSize = 50;

const fields = `fragment fields on Issue {
  number title url state stateReason
  repository { nameWithOwner }
  labels(first: 20) { totalCount nodes { name } }
  assignees(first: 10) { totalCount nodes { login } }
  issueDependenciesSummary { totalBlockedBy }
  blockedBy(first: 20) { nodes { number title state repository { nameWithOwner } } }
}`;

const listQuery = `query($owner: String!, $name: String!, $first: Int!, $after: String,
  $states: [IssueState!], $labels: [String!]) {
  repository(owner: $owner, name: $name) {
    issues(first: $first, after: $after, states: $states, labels: $labels,
      orderBy: {field: CREATED_AT, direction: DESC}) {
      totalCount pageInfo { hasNextPage endCursor } nodes { ...fields }
    }
  }
}
${fields}`;

// `repository` is asked too, as a search of one the user cannot see only finds nothing.
const searchQuery = `query($owner: String!, $name: String!, $first: Int!,
  $after: String, $search: String!) {
  repository(owner: $owner, name: $name) { id }
  search(type: ISSUE, query: $search, first: $first, after: $after) {
    issueCount pageInfo { hasNextPage endCursor } nodes { ...fields }
  }
}
${fields}`;

export const notFoundOnly = (errors: unknown) =>
  Array.isArray(errors) && errors.length > 0 &&
  errors.every((error) => record(error).type === "NOT_FOUND");

/** GraphQL tells errors in a 200 body, so only a whole or a not-found answer counts. */
export function answered(body: unknown): boolean {
  const { data, errors } = record(body);
  return errors === undefined
    ? typeof data === "object" && data !== null
    : notFoundOnly(errors);
}

export const nodesOf = (connection: unknown): Record<string, unknown>[] => {
  const { nodes } = record(connection);
  return (Array.isArray(nodes) ? nodes : [])
    .filter((node) => node !== null)
    .map(record);
};

export const repoOf = (issue: Record<string, unknown>) =>
  String(record(issue.repository).nameWithOwner);

/** An Issue as answered, with a flag for each list GitHub holds more of. */
function shown(issue: Record<string, unknown>): object {
  const labels = nodesOf(issue.labels).map((label) => label.name);
  const assignees = nodesOf(issue.assignees).map((assignee) => assignee.login);
  const blockers = nodesOf(issue.blockedBy);
  const cut = (total: unknown, listed: unknown[]) => Number(total) > listed.length;
  return {
    number: issue.number,
    title: issue.title,
    url: issue.url,
    state: issue.state,
    state_reason: issue.stateReason,
    labels,
    assignees,
    blocked_by: blockers.map((blocker) => ({
      repo: repoOf(blocker),
      number: blocker.number,
      title: blocker.title,
      state: blocker.state,
    })),
    ...(cut(record(issue.labels).totalCount, labels) ? { labels_complete: false } : {}),
    ...(cut(record(issue.assignees).totalCount, assignees)
      ? { assignees_complete: false }
      : {}),
    ...(cut(record(issue.issueDependenciesSummary).totalBlockedBy, blockers)
      ? { blocked_by_complete: false }
      : {}),
  };
}

interface Asked {
  state?: string;
  labels?: string;
  query?: string;
  cursor?: string;
}

const quoted = (name: string) => `"${name.replaceAll(/["\\]/g, "\\$&")}"`;

/**
 * One page of Issues: those of the `repository.issues` list that `request` asks, or of
 * its `search`. A `repository` the user cannot see is `NOT_FOUND`.
 */
export async function readIssues(
  deps: GitHubDeps,
  token: string,
  request: { query: string; variables: object },
) {
  let body: unknown;
  try {
    const post = { method: "POST", path: "/graphql", auth: token, answered };
    body = (await call(deps, { ...post, body: request })).data;
  } catch (error) {
    throw unavailable("Listing the Issues", error);
  }
  const { data, errors } = record(body);
  const { repository, search } = record(data);
  if (errors !== undefined || repository === null) {
    throw notFound();
  }
  const found = record(search ?? record(repository).issues);
  const total = found.totalCount ?? found.issueCount;
  if (typeof total !== "number" || !Array.isArray(found.nodes)) {
    throw new WorkerError(502, "GITHUB_UNAVAILABLE", "GitHub returned no Issues");
  }
  const { hasNextPage, endCursor } = record(found.pageInfo);
  return {
    repository: record(repository),
    nodes: nodesOf(found),
    total,
    hasNextPage: hasNextPage === true,
    endCursor,
  };
}

/** A page of the Issues of `repo`: all of them, or those `query` finds. */
export async function issueSearch(
  deps: GitHubDeps,
  token: string,
  repo: string,
  { state = "all", labels = "", query, cursor }: Asked,
): Promise<object> {
  const [owner, name] = repo.split("/");
  const names = labels.split(",").map((label) => label.trim()).filter(Boolean);
  const variables = { owner, name, first: pageSize, after: cursor };
  let request;
  if (query === undefined) {
    request = {
      query: listQuery,
      variables: {
        ...variables,
        states: state === "all" ? null : [state.toUpperCase()],
        labels: names.length === 0 ? null : names,
      },
    };
  } else {
    requireConfined(query);
    const search = [
      `repo:${repo}`,
      "is:issue",
      ...(state === "all" ? [] : [`is:${state}`]),
      ...names.map((label) => `label:${quoted(label)}`),
      query,
    ].join(" ");
    request = { query: searchQuery, variables: { ...variables, search } };
  }
  const found = await readIssues(deps, token, request);
  const { total, hasNextPage, endCursor } = found;
  const wanted = repo.toLowerCase();
  return {
    // A pull request has none of the Issue fields, and boolean operators in `query`
    // could widen a search past this repository.
    issues: found.nodes
      .filter((issue) => repoOf(issue).toLowerCase() === wanted)
      .map(shown),
    total_count: total,
    next_cursor: hasNextPage ? endCursor : null,
    ...(query === undefined ? {} : { note: "A search answers at most 1,000 results." }),
  };
}
