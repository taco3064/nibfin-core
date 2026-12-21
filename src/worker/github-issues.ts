// The Worker's reads and writes of Issues for the MCP tools, GraphQL included, made
// with the user's own token and retried like every GitHub call (Proposal R4.37). A create
// is sent again only after GitHub shows it has not taken effect (R4.38).
import {
  type Answer,
  attempt,
  call,
  type Call,
  CallFailed,
  type GitHubDeps,
  maxRetries,
  perPage,
  record,
  textOf,
  texts,
  unavailable,
} from "./github.ts";
import { WorkerError } from "./http.ts";

/** An Issue, or a pull request, which GitHub also answers as an Issue. */
export interface Issue {
  number: number;
  title: string;
  url: string;
  open: boolean;
  labels: string[];
  assignees: string[];
  /** How many comments it has. */
  comments: number;
  pullRequest: boolean;
}

export interface IssueComment {
  body: string;
  updatedAt: string;
  login: string;
  /** Whether a Bot account wrote it. */
  bot: boolean;
  url: string;
}

export function repoPath(repo: string): string {
  const [owner, name] = repo.split("/");
  return `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
}

/** One call with the user's token; `what` names it in the error. */
async function userCall(
  deps: GitHubDeps,
  what: string,
  request: Call,
  absent = false,
): Promise<Answer> {
  try {
    return await call(deps, request, absent);
  } catch (error) {
    // A check before a re-sent create has named its own failure already.
    if (error instanceof WorkerError) {
      throw error;
    }
    throw unavailable(what, error);
  }
}

export function issueOf(data: unknown): Issue {
  const found = record(data);
  const { number, title, state, labels, assignees, comments } = found;
  if (typeof number !== "number" || typeof title !== "string") {
    throw new WorkerError(502, "GITHUB_UNAVAILABLE", "GitHub returned no Issue");
  }
  const named = (list: unknown, key: string) =>
    texts(Array.isArray(list) ? list.map((item) => record(item)[key]) : []);
  return {
    number,
    title,
    url: textOf(found.html_url),
    open: state === "open",
    labels: named(labels, "name"),
    assignees: named(assignees, "login"),
    comments: typeof comments === "number" ? comments : 0,
    pullRequest: found.pull_request !== undefined,
  };
}

export function listOf(data: unknown, what: string): unknown[] {
  if (!Array.isArray(data)) {
    throw new WorkerError(502, "GITHUB_UNAVAILABLE", `GitHub returned no ${what}`);
  }
  return data;
}

/** Issue `issue` of `repo`, or undefined for a 404. */
export async function issueIn(
  deps: GitHubDeps,
  token: string,
  repo: string,
  issue: number,
): Promise<Issue | undefined> {
  const path = `${repoPath(repo)}/issues/${issue}`;
  const request = { method: "GET", path, auth: token };
  const answer = await userCall(deps, "Reading the Issue", request, true);
  return answer.status === 404 ? undefined : issueOf(answer.data);
}

/** The open Issues and pull requests `login` created in `repo`: one page of them. */
export async function openIssuesBy(
  deps: GitHubDeps,
  token: string,
  repo: string,
  login: string,
): Promise<Issue[]> {
  const creator = encodeURIComponent(login);
  const query = `creator=${creator}&state=open&per_page=${perPage}`;
  const path = `${repoPath(repo)}/issues?${query}`;
  const request = { method: "GET", path, auth: token };
  const answer = await userCall(deps, "Listing the Issues", request);
  return listOf(answer.data, "Issue list").map(issueOf);
}

/**
 * Files an Issue for the token user `login`, who has no open one of that title: one
 * found after a failed attempt is the one that attempt created.
 */
export async function createIssue(
  deps: GitHubDeps,
  token: string,
  repo: string,
  login: string,
  issue: { title: string; body: string; labels: string[]; assignees: string[] },
): Promise<Issue> {
  const path = `${repoPath(repo)}/issues`;
  let made: Issue | undefined;
  const done = async () => {
    made = (await openIssuesBy(deps, token, repo, login))
      .find((found) => !found.pullRequest && found.title === issue.title);
    return made !== undefined;
  };
  const request = { method: "POST", path, auth: token, body: issue, done };
  const answer = await userCall(deps, "Creating the Issue", request);
  return made ?? issueOf(answer.data);
}

export async function addLabels(
  deps: GitHubDeps,
  token: string,
  repo: string,
  issue: number,
  labels: string[],
): Promise<void> {
  const path = `${repoPath(repo)}/issues/${issue}/labels`;
  const request = { method: "POST", path, auth: token, body: { labels } };
  await userCall(deps, "Adding the label", request);
}

export async function addAssignees(
  deps: GitHubDeps,
  token: string,
  repo: string,
  issue: number,
  assignees: string[],
): Promise<void> {
  const path = `${repoPath(repo)}/issues/${issue}/assignees`;
  const request = { method: "POST", path, auth: token, body: { assignees } };
  await userCall(deps, "Adding the Assignee", request);
}

export function commentOf(data: unknown): IssueComment {
  const found = record(data);
  const { login, type } = record(found.user);
  return {
    body: textOf(found.body),
    updatedAt: textOf(found.updated_at),
    login: textOf(login),
    bot: type === "Bot",
    url: textOf(found.html_url),
  };
}

/** Page `page` of an Issue's comments, `perPage` a page, the oldest first. */
export async function issueComments(
  deps: GitHubDeps,
  token: string,
  repo: string,
  issue: number,
  page: number,
): Promise<IssueComment[]> {
  const query = `per_page=${perPage}&page=${page}`;
  const path = `${repoPath(repo)}/issues/${issue}/comments?${query}`;
  const request = { method: "GET", path, auth: token };
  const answer = await userCall(deps, "Listing the comments", request);
  return listOf(answer.data, "comment list").map(commentOf);
}

/**
 * Comments `body` as the token user `login`. `earlier` are all the comments the Issue
 * had: the same text of theirs found beyond those after a failed attempt is the one
 * that attempt wrote.
 */
export async function createComment(
  deps: GitHubDeps,
  token: string,
  repo: string,
  issue: number,
  login: string,
  body: string,
  earlier: readonly IssueComment[],
): Promise<IssueComment> {
  const path = `${repoPath(repo)}/issues/${issue}/comments`;
  const known = new Set(earlier.map((comment) => comment.url));
  const page = Math.floor(earlier.length / perPage) + 1;
  let made: IssueComment | undefined;
  const done = async () => {
    made = (await issueComments(deps, token, repo, issue, page)).find((found) =>
      found.login === login && found.body === body && !known.has(found.url));
    return made !== undefined;
  };
  const request = { method: "POST", path, auth: token, body: { body }, done };
  const answer = await userCall(deps, "Writing the comment", request);
  return made ?? commentOf(answer.data);
}

/** Removes a label from an Issue; a 404 says it is not on it. */
export async function removeLabel(
  deps: GitHubDeps,
  token: string,
  repo: string,
  issue: number,
  label: string,
): Promise<void> {
  const path = `${repoPath(repo)}/issues/${issue}/labels/${encodeURIComponent(label)}`;
  const request = { method: "DELETE", path, auth: token };
  await userCall(deps, "Removing the label", request, true);
}

export interface GraphqlAnswer {
  /** Possibly partial: what GitHub could not answer is null. */
  data: Record<string, unknown>;
  errors: unknown[];
}

/**
 * One GraphQL request with the user's token, retried like every GitHub call on a
 * failed status or any `errors` (R4.37). After the last retry the partial `data` is
 * returned with the errors; an answer without `data` fails.
 */
export async function graphql(
  deps: GitHubDeps,
  token: string,
  query: string,
  variables: Record<string, unknown>,
): Promise<GraphqlAnswer> {
  const body = { query, variables };
  const request = { method: "POST", path: "/graphql", auth: token, body };
  let status = 0;
  let found: GraphqlAnswer | undefined;
  for (let k = 0; k <= maxRetries; k += 1) {
    if (k > 0) {
      await deps.wait(k * k);
    }
    const answer = await attempt(deps, request);
    status = answer.status;
    found = undefined;
    const { data, errors } = record(answer.data);
    if (status >= 200 && status < 300 && typeof data === "object" && data !== null) {
      found = { data: record(data), errors: Array.isArray(errors) ? errors : [] };
      if (found.errors.length === 0) {
        break;
      }
    }
  }
  if (found === undefined) {
    throw unavailable("The GraphQL request", new CallFailed(status));
  }
  return found;
}
