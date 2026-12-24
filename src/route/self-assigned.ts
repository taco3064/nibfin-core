// Whether an Assignee's first job may start without asking for their consent: they
// assigned the Issue to themself, or the Scope stage split it from a request of theirs.
import {
  type ActingClient,
  GitHubError,
  type IssueOrigin,
  type IssueRef,
  nibfinLabels,
  readAssigner,
  readIssueOrigin,
} from "../github/index.ts";
import type { WorkerScope } from "./dispatch.ts";

/** An `Origin:` line, whole, that names a github.com Issue. */
const originLine =
  /^Origin: https:\/\/github\.com\/([\w-]+)\/(?!\.{1,2}\/)([\w.-]+)\/issues\/([1-9]\d*)$/;

/** The Issues the `Origin:` lines of `body` name, once each. */
function requestsOf(body: string): IssueRef[] {
  const found = new Map<string, IssueRef>();
  for (const line of body.split(/\r?\n/)) {
    const match = originLine.exec(line.trim());
    if (match !== null) {
      const [text, owner, repo, number] = match;
      found.set(text, { owner, repo, number: Number(number) });
    }
  }
  return [...found.values()];
}

/**
 * The answer of `run`, or `undefined` after logging why GitHub could not be read, so
 * that the Assignee is asked. Any other error propagates.
 */
async function readable<T>(
  scope: WorkerScope,
  issue: IssueRef,
  run: (client: ActingClient) => Promise<T>,
): Promise<T | undefined> {
  try {
    return await run(scope.client);
  } catch (error) {
    if (!(error instanceof GitHubError) || error.code !== "GITHUB_READ_FAILED") {
      throw error;
    }
    scope.log(`${issue.owner}/${issue.repo}#${issue.number}: ${error.message}`);
    return undefined;
  }
}

/** True for a `request` Issue, open or closed, that the user `id` is assigned to. */
function isRequestOf(origin: IssueOrigin, id: number): boolean {
  return (
    !origin.pullRequest &&
    origin.labels.includes(nibfinLabels.request) &&
    origin.assignees.includes(id)
  );
}

/**
 * Whether the assignment of the user `assignee` on `issue` that is now in force needs no
 * consent: the user made it themself, or the Nibfin App created the Issue and made it,
 * and an `Origin:` line names a `request` assigned to the same user. The line alone is
 * not enough, as anyone who can edit the Issue can write one. People are compared by
 * user id. False, so that the user is asked, also when GitHub cannot tell: the reason
 * is logged.
 */
export async function assignedOwnWork(
  scope: WorkerScope,
  issue: IssueRef,
  assignee: number,
): Promise<boolean> {
  const assigner = await readable(scope, issue, (client) =>
    readAssigner(client, issue, assignee),
  );
  if (typeof assigner === "string") {
    const missing =
      assigner === "no-event" ? "no assigned event" : "no assigner in the event";
    scope.log(
      `${issue.owner}/${issue.repo}#${issue.number}: cannot tell who assigned ` +
        `Assignee ${assignee}: ${missing}`,
    );
    return false;
  }
  if (assigner === assignee) {
    return true;
  }
  const app = scope.client.actor.id;
  if (assigner !== app) {
    return false;
  }
  const own = await readable(scope, issue, (client) => readIssueOrigin(client, issue));
  if (own?.author !== app) {
    return false;
  }
  for (const request of requestsOf(own.body)) {
    const origin = await readable(scope, issue, (client) =>
      readIssueOrigin(client, request),
    );
    if (origin !== undefined && isRequestOf(origin, assignee)) {
      return true;
    }
  }
  return false;
}
