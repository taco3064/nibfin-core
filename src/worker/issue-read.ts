// One Issue with its text and a page of its comments, as evidence for a quality review
// (Proposal R14.30), read by one GraphQL call with the signed-in user's own token
// (R14.1). Nothing read is stored (R2.12).
import { call, type GitHubDeps, record, unavailable } from "./github.ts";
import { withoutHiddenData } from "./hidden-data.ts";
import { WorkerError } from "./http.ts";
import { answered, nodesOf } from "./issue-search.ts";
import { notFound } from "./repo-reads.ts";
import { cursorFields, cursorOf, isAfter } from "./tool-cursor.ts";

/** The most comments of one answer. */
const commentPage = 10;
/** The bytes of bodies after which one answer takes no further comment. */
const maxBodyBytes = 64 * 1024;

const query = `query($owner: String!, $name: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    issueOrPullRequest(number: $number) {
      __typename
      ... on Issue {
        number title url state stateReason createdAt closedAt body
        labels(first: 100) { nodes { name } }
        comments(first: ${commentPage}, after: $after) {
          totalCount
          edges { cursor node { author { login } createdAt url body } }
          pageInfo { hasNextPage }
        }
      }
    }
  }
}`;

const byteLength = (text: string) => new TextEncoder().encode(text).length;

/** The comment cursor to go on after, from the `next_cursor` of this Issue. */
function positionOf(cursor: string, repo: string, issue: number): string {
  const fields = cursorFields(cursor);
  if (
    typeof fields?.repo !== "string" ||
    fields.repo.toLowerCase() !== repo.toLowerCase() ||
    fields.issue !== issue ||
    !isAfter(fields.after) ||
    fields.after === null
  ) {
    const message = "The cursor is not one of this call: send `next_cursor` as it " +
      "came, with the same `repo` and `issue`";
    throw new WorkerError(422, "CURSOR_INVALID", message);
  }
  return fields.after;
}

/**
 * The Issue `issue` of `repo` with its next comments after `cursor`; the body comes
 * with the first page only. Long hidden HTML comments are left out of both unless `raw`.
 */
export async function issueRead(
  deps: GitHubDeps,
  token: string,
  repo: string,
  issue: number,
  cursor?: string,
  raw = false,
): Promise<object> {
  const after = cursor === undefined ? null : positionOf(cursor, repo, issue);
  const [owner, name] = repo.split("/");
  let body: unknown;
  try {
    body = (await call(deps, {
      method: "POST",
      path: "/graphql",
      auth: token,
      body: { query, variables: { owner, name, number: issue, after } },
      answered,
    })).data;
  } catch (error) {
    throw unavailable("Reading the Issue", error);
  }
  const { data, errors } = record(body);
  const { repository } = record(data);
  if (repository === null) {
    throw notFound();
  }
  const found = record(repository).issueOrPullRequest;
  if (found === null) {
    const message = "No such Issue, or you cannot see it";
    throw new WorkerError(404, "NOT_FOUND", message);
  }
  const node = record(found);
  if (node.__typename === "PullRequest") {
    const message = `#${issue} is a pull request; \`issue_read\` reads Issues`;
    throw new WorkerError(400, "INVALID_ARGUMENT", message);
  }
  if (errors !== undefined) {
    throw notFound();
  }
  const connection = record(node.comments);
  const { edges, totalCount } = connection;
  if (typeof node.number !== "number" || !Array.isArray(edges)) {
    throw new WorkerError(502, "GITHUB_UNAVAILABLE", "GitHub returned no Issue");
  }
  // The page's bytes are counted on the texts as they are answered.
  const shown = (written: unknown) =>
    raw ? String(written) : withoutHiddenData(String(written));
  const text = after === null ? shown(node.body) : undefined;
  let bytes = byteLength(text ?? "");
  const comments: object[] = [];
  let last: unknown = null;
  for (const edge of edges.map(record)) {
    const comment = record(edge.node);
    const said = shown(comment.body);
    bytes += byteLength(said);
    // The first is taken whatever its length, so that every call gets further.
    if (comments.length > 0 && bytes > maxBodyBytes) {
      break;
    }
    comments.push({
      author: record(comment.author).login ?? null,
      created_at: comment.createdAt,
      url: comment.url,
      body: said,
    });
    last = edge.cursor;
  }
  const more = comments.length < edges.length ||
    record(connection.pageInfo).hasNextPage === true;
  return {
    repo,
    number: node.number,
    title: node.title,
    url: node.url,
    state: node.state,
    state_reason: node.stateReason,
    labels: nodesOf(node.labels).map((label) => label.name),
    created_at: node.createdAt,
    closed_at: node.closedAt,
    ...(text === undefined ? {} : { body: text }),
    comments,
    comments_total: totalCount,
    complete: !more,
    ...(more ? { next_cursor: cursorOf({ repo, issue, after: last }) } : {}),
  };
}
