// The `answer` tool: comments the user's answer on a `pending` Issue and removes
// `pending`, which wakes the Issue. It previews first (Proposal R5.21). An Issue whose
// stop Nibfin's exclusion record covers is refused: only a decision on the record
// counts for it, and removing `pending` without one counts as a rerun (R4.51, R4.52).
import {
  parseRepairRecord,
  pendingCommentKey,
  repairCommentKey,
  scopeRequestCommentKey,
} from "../stages/repair-format.ts";
import { repoAccess, userOf } from "./github-user.ts";
import { type GitHubDeps, perPage } from "./github.ts";
import {
  createComment,
  type Issue,
  type IssueComment,
  issueComments,
  issueIn,
  removeLabel,
} from "./github-issues.ts";
import { WorkerError } from "./http.ts";
import {
  type Arguments,
  confirmArgument,
  confirmSchema,
  invalid,
  issueArgument,
  issueSchema,
  onlyKeys,
  previewFirst,
  repoArgument,
  repoSchema,
  textArgument,
  type IssueTool,
} from "./mcp-issue-tool.ts";
import { toolResult } from "./mcp-tools.ts";

const label = "pending";

const marker = (key: string) => `<!-- nibfin:${key} -->`;
const causeMarkers = [marker(pendingCommentKey), marker(scopeRequestCommentKey)];
const firstLine = (body: string) => body.split("\n")[0];
const isRecord = (body: string) =>
  firstLine(body) === marker(repairCommentKey) && parseRepairRecord(body) !== undefined;

/**
 * Pages of comments read. With them a confirmed call makes 11 GitHub calls, 44 with
 * every retry, and at most 4 reads more before a comment is sent again, within the 50
 * subrequests of a Workers Free request.
 */
const maxCommentPages = 5;

export const answerTool: IssueTool = {
  checksArguments: true,
  definition: {
    name: "answer",
    title: "Answer pending Issue",
    description:
      "Answer a pending Issue: comment the user's answer as given, then remove " +
      "pending. Needs triage on the repository. An Issue with an exclusion record is " +
      `refused. ${previewFirst}`,
    inputSchema: {
      type: "object",
      properties: {
        repo: repoSchema,
        issue: issueSchema,
        text: { type: "string", minLength: 1 },
        confirm: confirmSchema,
      },
      required: ["repo", "issue", "text"],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: true,
    },
  },
  run: ({ deps }, token, args) => run(deps, token, args),
};

async function run(deps: GitHubDeps, token: string, args: Arguments): Promise<object> {
  onlyKeys(args, ["repo", "issue", "text", "confirm"]);
  const asked = repoArgument(args.repo);
  const number = issueArgument(args.issue);
  const text = textArgument(args.text, "text");
  if (text.trim() === "") {
    throw invalid("text must not be empty");
  }
  const confirm = confirmArgument(args.confirm);
  const issue = await pendingIssue(deps, token, asked, number);
  const access = await repoAccess(deps, token, asked);
  if (access === undefined || !access.triage) {
    const message = `Answering needs triage or higher on ${asked}`;
    throw new WorkerError(403, "TRIAGE_REQUIRED", message);
  }
  const repo = access.fullName;
  const { login } = await userOf(deps, token);
  const comments = await allComments(deps, token, repo, issue);
  refuseCovered(comments);
  const last = comments.at(-1);
  const posted = last?.login === login && last.body === text ? last : undefined;
  if (!confirm) {
    return toolResult({
      preview: true,
      repo,
      issue: number,
      url: issue.url,
      title: issue.title,
      comment: posted === undefined
        ? { current: "none", after: text }
        : `no change needed: your answer is already the last comment (${posted.url})`,
      labels: {
        current: issue.labels,
        after: issue.labels.filter((name) => name !== label),
      },
    });
  }
  const comment = posted ??
    await createComment(deps, token, repo, number, login, text, comments);
  await removeLabel(deps, token, repo, number, label);
  const read = await issueIn(deps, token, repo, number);
  if (read === undefined || read.labels.includes(label)) {
    const message = `${issue.url} still has ${label}; remove it on GitHub`;
    throw new WorkerError(502, "PENDING_NOT_REMOVED", message);
  }
  return toolResult(
    { repo, issue: number, url: issue.url, comment_url: comment.url, pending: false });
}

/** The Issue, when it is one that waits for an answer. */
async function pendingIssue(
  deps: GitHubDeps,
  token: string,
  repo: string,
  number: number,
): Promise<Issue> {
  const issue = await issueIn(deps, token, repo, number);
  const refuse = (code: string, what: string) =>
    new WorkerError(409, code, `${repo}#${number} ${what}`);
  if (issue === undefined) {
    throw refuse("ISSUE_NOT_FOUND", "is not found");
  }
  if (issue.pullRequest) {
    throw refuse("NOT_AN_ISSUE", "is a pull request");
  }
  if (!issue.open) {
    throw refuse("ISSUE_CLOSED", "is closed");
  }
  if (!issue.labels.includes(label)) {
    throw refuse("NOT_PENDING", `has no ${label} label`);
  }
  return issue;
}

async function allComments(
  deps: GitHubDeps,
  token: string,
  repo: string,
  issue: Issue,
): Promise<IssueComment[]> {
  const pages = Math.ceil(issue.comments / perPage);
  if (pages > maxCommentPages) {
    const message = `${issue.url} has too many comments to check; answer it on GitHub`;
    throw new WorkerError(409, "ISSUE_TOO_LONG", message);
  }
  const comments: IssueComment[] = [];
  for (let page = 1; page <= pages; page += 1) {
    comments.push(...await issueComments(deps, token, repo, issue.number, page));
  }
  return comments;
}

const latest = (comments: readonly IssueComment[]) =>
  comments.reduce<IssueComment | undefined>(
    (best, found) =>
      best === undefined || Date.parse(found.updatedAt) >= Date.parse(best.updatedAt)
        ? found
        : best,
    undefined);

/**
 * Refuses when a repair record is as new as the latest note that explains the stop,
 * or there is no such note. A record counts whoever wrote it and a note only from a
 * Bot, so a forged comment can only make this refuse.
 */
function refuseCovered(comments: readonly IssueComment[]): void {
  const record = latest(comments.filter((comment) => isRecord(comment.body)));
  if (record === undefined) {
    return;
  }
  const cause = latest(comments.filter(
    (comment) => comment.bot && causeMarkers.includes(firstLine(comment.body))));
  if (cause !== undefined &&
    Date.parse(record.updatedAt) < Date.parse(cause.updatedAt)) {
    return;
  }
  const message =
    "Nibfin's exclusion record covers this stop: use the exclusion tool to choose an " +
    "option or answer the record; in the state `act`, follow its advice and then " +
    `resume, which removes pending. Record: ${record.url}`;
  throw new WorkerError(409, "EXCLUSION_RECORD", message);
}
