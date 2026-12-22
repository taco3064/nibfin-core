// The `request` tool: files an Issue labelled `request` and assigned to the user, for
// the Scope stage to turn into implementation Issues (Proposal R3.2). It previews
// first (R5.21) and takes an open Issue of the user with the same title as the request
// already filed, so a repeated call opens no second one.
import { repoAccess, userOf } from "./github-user.ts";
import type { GitHubDeps } from "./github.ts";
import {
  addAssignees,
  addLabels,
  createIssue,
  type Issue,
  issueIn,
  openIssuesBy,
} from "./github-issues.ts";
import { WorkerError } from "./http.ts";
import {
  type Arguments,
  confirmArgument,
  confirmSchema,
  invalid,
  onlyKeys,
  previewFirst,
  repoArgument,
  repoSchema,
  textArgument,
  type IssueTool,
} from "./mcp-issue-tool.ts";
import { toolResult } from "./mcp-tools.ts";

const label = "request";
const maxTitle = 256;

export const requestTool: IssueTool = {
  checksArguments: true,
  definition: {
    name: "request",
    title: "File request",
    description:
      "File a request Issue, assigned to the user, for Nibfin's Scope stage to turn " +
      `into implementation Issues. Needs triage on the repository. ${previewFirst}`,
    inputSchema: {
      type: "object",
      properties: {
        repo: repoSchema,
        title: { type: "string", minLength: 1, maxLength: maxTitle },
        body: { type: "string" },
        confirm: confirmSchema,
      },
      required: ["repo", "title", "body"],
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

const labelled = (issue: Issue) => issue.labels.includes(label);

const assigned = (issue: Issue, login: string) =>
  issue.assignees.some((name) => name.toLowerCase() === login.toLowerCase());

async function run(deps: GitHubDeps, token: string, args: Arguments): Promise<object> {
  onlyKeys(args, ["repo", "title", "body", "confirm"]);
  const asked = repoArgument(args.repo);
  const title = textArgument(args.title, "title").trim();
  if (title === "" || title.length > maxTitle) {
    throw invalid(`title must be 1 to ${maxTitle} characters`);
  }
  const body = textArgument(args.body, "body");
  const confirm = confirmArgument(args.confirm);
  const { login } = await userOf(deps, token);
  const access = await repoAccess(deps, token, asked);
  if (access === undefined) {
    const message = `${asked} is not found, or the Nibfin App is not installed on it`;
    throw new WorkerError(404, "REPO_NOT_FOUND", message);
  }
  // Without it GitHub drops the label, and the Issue would be no request.
  if (!access.triage) {
    const message = `Filing a request needs triage or higher on ${access.fullName}`;
    throw new WorkerError(403, "TRIAGE_REQUIRED", message);
  }
  const repo = access.fullName;
  const earlier = (await openIssuesBy(deps, token, repo, login))
    .find((issue) => !issue.pullRequest && issue.title === title);
  if (!confirm) {
    return toolResult(preview(repo, title, body, login, earlier));
  }
  const issue = earlier ?? await createIssue(deps, token, repo, login,
    { title, body, labels: [label], assignees: [login] });
  if (!labelled(issue)) {
    await tried(addLabels(deps, token, repo, issue.number, [label]));
  }
  if (!assigned(issue, login)) {
    await tried(addAssignees(deps, token, repo, issue.number, [login]));
  }
  const read = await issueIn(deps, token, repo, issue.number);
  const missing = [
    ...(read !== undefined && labelled(read) ? [] : [`the ${label} label`]),
    ...(read !== undefined && assigned(read, login) ? [] : [`the Assignee ${login}`]),
  ];
  if (missing.length > 0) {
    const message = `${issue.url} lacks ${missing.join(" and ")}; add it on GitHub`;
    throw new WorkerError(502, "REQUEST_INCOMPLETE", message);
  }
  return toolResult({
    repo,
    issue: issue.number,
    url: issue.url,
    title: read!.title,
    labelled: true,
    assigned: true,
    existing: earlier !== undefined,
  });
}

/**
 * Waits for a write whose failure the read-back reports. A refused token still fails
 * the call, so that it is refreshed.
 */
async function tried(write: Promise<void>): Promise<void> {
  try {
    await write;
  } catch (error) {
    if (!(error instanceof WorkerError) || error.code === "USER_TOKEN_INVALID") {
      throw error;
    }
  }
}

/** Each item's value now and after the confirmed call. */
function preview(
  repo: string,
  title: string,
  body: string,
  login: string,
  earlier: Issue | undefined,
): object {
  const unchanged = "no change needed";
  return {
    preview: true,
    repo,
    title,
    body,
    issue: earlier === undefined
      ? { current: "none", after: "a new open Issue" }
      : {
          current: earlier.url,
          after: `${unchanged}: this open Issue of yours has the same title, and its ` +
            "body stays as it is",
        },
    label: earlier !== undefined && labelled(earlier)
      ? unchanged
      : { current: "none", after: label },
    assignee: earlier !== undefined && assigned(earlier, login)
      ? unchanged
      : { current: "none", after: login },
  };
}
