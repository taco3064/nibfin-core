// The GitHub calls that file the `request` of new CodeQL alerts (Proposal R3.80,
// R3.82), made with an installation token narrowed to one repository and retried like
// every GitHub call (R4.37). A create or a comment is sent again only after a read shows
// that it did not take effect (R4.38).
import { issueOfBranch } from "../github/branches.ts";
import { nibfinLabels } from "../github/labels.ts";
import { appJwt } from "./app-jwt.ts";
import type { Config } from "./config.ts";
import { mint } from "./github-app.ts";
import {
  commentOf,
  type Issue,
  type IssueComment,
  issueOf,
  listOf,
  repoPath,
} from "./github-issues.ts";
import {
  type Answer,
  call,
  type Call,
  type GitHubDeps,
  perPage,
  record,
  textOf,
  unavailable,
} from "./github.ts";

/** An Issue with what tells whether Nibfin wrote it. */
export interface FoundIssue extends Issue {
  body: string;
  /** Whether a Bot account wrote it. */
  bot: boolean;
}

/** One repository and the token that reaches it. */
export interface Repository {
  deps: GitHubDeps;
  token: string;
  /** `owner/name`. */
  repo: string;
}

/** A token of `installation` for `repo` alone, with what filing needs and no more. */
export async function alertToken(
  deps: GitHubDeps,
  config: Config,
  installation: number,
  repo: string,
): Promise<string> {
  const jwt = await appJwt(config, deps.now());
  const permissions = {
    issues: "write",
    pull_requests: "read",
    metadata: "read",
  } as const;
  const repositories = [repo.split("/")[1]];
  const { token } = await mint(deps, jwt, installation, { repositories, permissions });
  return token;
}

/** One call with the repository's token; `what` names it in the error. */
async function send(
  { deps }: Repository,
  what: string,
  request: Call,
  absent = false,
): Promise<Answer> {
  try {
    return await call(deps, request, absent);
  } catch (error) {
    throw unavailable(what, error, "installation");
  }
}

/** `GET` of `end` under the repository. */
function read(at: Repository, end: string, more: Partial<Call> = {}): Call {
  const path = `${repoPath(at.repo)}${end}`;
  return { method: "GET", path, auth: at.token, ...more };
}

function write(at: Repository, end: string, body: unknown): Call {
  return { ...read(at, end), method: "POST", body };
}

function foundOf(data: unknown): FoundIssue {
  const { body, user } = record(data);
  return { ...issueOf(data), body: textOf(body), bot: record(user).type === "Bot" };
}

/**
 * Page `page` of the open Issues and pull requests, the newest first, only those with
 * `label` if one is given. `full` says that there may be a further page.
 */
export async function openIssues(
  at: Repository,
  page: number,
  label?: string,
): Promise<{ issues: FoundIssue[]; full: boolean }> {
  const labelled = label === undefined ? "" : `&labels=${encodeURIComponent(label)}`;
  const query = `state=open${labelled}&per_page=${perPage}&page=${page}`;
  const answer = await send(at, "Listing the Issues", read(at, `/issues?${query}`));
  const list = listOf(answer.data, "Issue list");
  return { issues: list.map(foundOf), full: list.length === perPage };
}

/** Issue `number`, or undefined when there is none or it was deleted. */
export async function readIssue(
  at: Repository,
  number: number,
): Promise<FoundIssue | undefined> {
  const request = read(at, `/issues/${number}`, { answers: [410] });
  const answer = await send(at, "Reading the Issue", request, true);
  return answer.status === 404 || answer.status === 410
    ? undefined
    : foundOf(answer.data);
}

/** Page `page` of an Issue's comments, the oldest first. */
export async function comments(
  at: Repository,
  issue: number,
  page: number,
): Promise<IssueComment[]> {
  const end = `/issues/${issue}/comments?per_page=${perPage}&page=${page}`;
  const answer = await send(at, "Listing the comments", read(at, end));
  return listOf(answer.data, "comment list").map(commentOf);
}

/**
 * Creates the `request`. `filed` reads whether an Issue that takes its place is there,
 * before the create is sent again; when it finds one, nothing is returned.
 */
export async function createRequest(
  at: Repository,
  issue: { title: string; body: string; assignee: string | undefined },
  filed: () => Promise<boolean>,
): Promise<number | undefined> {
  const { title, body, assignee } = issue;
  const assignees = assignee === undefined ? [] : [assignee];
  const sent = { title, body, labels: [nibfinLabels.request], assignees };
  const request = { ...write(at, "/issues", sent), done: filed };
  const answer = await send(at, "Creating the Issue", request);
  return answer.data === undefined ? undefined : issueOf(answer.data).number;
}

/** Comments on an Issue; `done` reads whether the comment is there already. */
export async function createComment(
  at: Repository,
  issue: number,
  body: string,
  done: () => Promise<boolean>,
): Promise<void> {
  const request = { ...write(at, `/issues/${issue}/comments`, { body }), done };
  await send(at, "Writing the comment", request);
}

export async function addAssignee(
  at: Repository,
  issue: number,
  login: string,
): Promise<void> {
  const request = write(at, `/issues/${issue}/assignees`, { assignees: [login] });
  await send(at, "Adding the Assignee", request);
}

export async function addRequestLabel(at: Repository, issue: number): Promise<void> {
  const body = { labels: [nibfinLabels.request] };
  await send(at, "Adding the label", write(at, `/issues/${issue}/labels`, body));
}

/** A merged pull request whose branch is an Issue's. */
export interface Delivery {
  pull: number;
  issue: number;
  mergedAt: number;
}

/**
 * Of the pull requests that hold `commit`, the one merged last whose branch names an
 * Issue. A commit GitHub does not know has none.
 */
export async function deliveryOf(
  at: Repository,
  commit: string,
): Promise<Delivery | undefined> {
  const request = read(at, `/commits/${commit}/pulls`, { answers: [422] });
  const answer = await send(at, "Listing the pull requests", request, true);
  if (answer.status === 404 || answer.status === 422) {
    return undefined;
  }
  const found = listOf(answer.data, "pull request list").flatMap((data) => {
    const { number, merged_at: merged, head } = record(data);
    const issue = issueOfBranch(textOf(record(head).ref));
    const mergedAt = Date.parse(textOf(merged));
    return issue === undefined || Number.isNaN(mergedAt)
      ? []
      : [{ pull: number as number, issue, mergedAt }];
  });
  return found.sort(mergedLast).at(0);
}

/** Orders the later merge first, and of two at once the higher pull request number. */
export const mergedLast = (a: Delivery, b: Delivery) =>
  b.mergedAt - a.mergedAt || b.pull - a.pull;

/** Whether `login` can be assigned in the repository. */
export async function isAssignable(at: Repository, login: string): Promise<boolean> {
  const request = read(at, `/assignees/${encodeURIComponent(login)}`);
  const answer = await send(at, "Checking the Assignee", request, true);
  return answer.status !== 404;
}

/** The repository owner's login when it is a user; an organization has none. */
export async function ownerUser(at: Repository): Promise<string | undefined> {
  const answer = await send(at, "Reading the repository", read(at, ""));
  const { login, type } = record(record(answer.data).owner);
  return type === "User" ? textOf(login) : undefined;
}
