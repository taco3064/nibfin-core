import type { ActingClient } from "./client.ts";
import { readBlocking } from "./dependencies.ts";
import { GitHubError, read } from "./errors.ts";
import { readIssueRecord } from "./issue-query.ts";
import { edgeMismatch, unassigned } from "./publish-steps.ts";
import { formatIssue, type IssueRef, type Repo } from "./repo.ts";
import { write } from "./write.ts";

/**
 * The writes the Scope stage publishes a request's plan with (#736): Issues, native
 * Blocked by edges (added, and moved off the request) and Assignees (added, and removed
 * when a failure request moves to another person). Each goes through
 * `write()` with a `confirm` that re-reads GitHub before any re-send (Proposal R4.37,
 * R4.38) and is read back.
 */

/** An Issue as a write needs it: its address, URL and REST `id`. */
export interface IssueHandle {
  ref: IssueRef;
  url: string;
  /** The REST `id` (not the number), which `issue_id` of a dependency names. */
  id: number;
}

interface RestIssue {
  id: number;
  number: number;
  html_url: string;
  title: string;
  body?: string | null;
  pull_request?: unknown;
  user?: { id: number } | null;
}

function handleOf(repo: Repo, issue: RestIssue): IssueHandle {
  return {
    ref: { owner: repo.owner, repo: repo.repo, number: issue.number },
    url: issue.html_url,
    id: issue.id,
  };
}

function unconfirmed(operation: string, reason: string): GitHubError {
  return new GitHubError("GITHUB_WRITE_UNCONFIRMED", operation, new Error(reason));
}

/** The native Blocked by list of an Issue, as the REST dependency endpoints name it. */
const dependencyPath =
  "/repos/{owner}/{repo}/issues/{issue_number}/dependencies/blocked_by";

const sameText = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/**
 * `GET /repos/{owner}/{repo}/issues/{issue_number}`: the Issue's handle with GitHub's
 * own URL. A pull request is `GITHUB_READ_FAILED`.
 */
export async function readIssueId(
  client: ActingClient,
  issue: IssueRef,
): Promise<IssueHandle> {
  const operation = `read the id of ${formatIssue(issue)}`;
  const { data } = await read(operation, () =>
    client.request("GET /repos/{owner}/{repo}/issues/{issue_number}", {
      owner: issue.owner,
      repo: issue.repo,
      issue_number: issue.number,
    }),
  );
  const found = data as RestIssue;
  if (found.pull_request !== undefined) {
    const cause = new Error(`${formatIssue(issue)} is a pull request`);
    throw new GitHubError("GITHUB_READ_FAILED", operation, cause);
  }
  return handleOf(issue, found);
}

/**
 * The newest Issue (not a pull request) the actor created in `repo` with exactly
 * `title` and `body`, from the first page (100) of the repository's Issue listing,
 * newest first; never search. A user actor is filtered with `creator`; an App bot
 * (`<slug>[bot]`) lists every Issue and keeps those whose author id is the bot's.
 * `undefined` when there is none.
 */
export async function findCreatedIssue(
  client: ActingClient,
  repo: Repo,
  title: string,
  body: string,
): Promise<IssueHandle | undefined> {
  const bot = client.actor.login.endsWith("[bot]");
  const { data } = await read(`list Issues of ${repo.owner}/${repo.repo}`, () =>
    client.request("GET /repos/{owner}/{repo}/issues", {
      owner: repo.owner,
      repo: repo.repo,
      state: "all",
      ...(bot ? {} : { creator: client.actor.login }),
      sort: "created",
      direction: "desc",
      per_page: 100,
    }),
  );
  const found = (data as RestIssue[]).find(
    (issue) =>
      issue.pull_request === undefined &&
      (!bot || issue.user?.id === client.actor.id) &&
      issue.title === title &&
      (issue.body ?? "") === body,
  );
  return found === undefined ? undefined : handleOf(repo, found);
}

/**
 * Creates an Issue with `title` and `body` only: no labels or Assignees, so it is not
 * eligible for Shape yet. An unknown outcome is checked with `findCreatedIssue`.
 */
export async function createIssue(
  client: ActingClient,
  repo: Repo,
  text: { title: string; body: string },
): Promise<IssueHandle> {
  return write(
    client,
    `create Issue "${text.title}" in ${repo.owner}/${repo.repo}`,
    async () => {
      const { data } = await client.request("POST /repos/{owner}/{repo}/issues", {
        owner: repo.owner,
        repo: repo.repo,
        title: text.title,
        body: text.body,
      });
      return handleOf(repo, data as RestIssue);
    },
    { confirm: () => findCreatedIssue(client, repo, text.title, text.body) },
  );
}

/**
 * Makes `blocked` natively Blocked by `blocker`
 * (`POST …/issues/{n}/dependencies/blocked_by` with the blocker's `issue_id`). An edge
 * already in place is not written again; a 4xx (such as an edge that already exists)
 * is recovered by reading the edge back. Both directions must read back: `blocked`'s
 * Blocked by has `blocker`, and `blocker`'s blocking has `blocked`; otherwise
 * `GITHUB_WRITE_UNCONFIRMED`. Returns whether it wrote.
 */
export async function addBlockedBy(
  client: ActingClient,
  blocked: Omit<IssueHandle, "id">,
  blocker: IssueHandle,
): Promise<boolean> {
  const operation = `add ${blocker.url} as Blocked by of ${blocked.url}`;
  const blockedByUrls = async () =>
    (await readIssueRecord(client, blocked.ref)).blockedBy.map((issue) => issue.url);
  const missing = async (blockingUrls?: readonly string[]) =>
    edgeMismatch(await blockedByUrls(), blockingUrls, blocked.url, blocker.url);
  const present = async () => (await missing()) === undefined;
  const confirm = async () => ((await present()) ? true : undefined);
  let wrote = false;
  if (!(await present())) {
    await write(
      client,
      operation,
      async () => {
        await client.request(`POST ${dependencyPath}`, {
          owner: blocked.ref.owner,
          repo: blocked.ref.repo,
          issue_number: blocked.ref.number,
          issue_id: blocker.id,
        });
        return true;
      },
      { confirm, recover: () => confirm() },
    );
    wrote = true;
  }
  const urls = await blockedByUrls();
  // The blocker's list is read only once the first direction holds.
  const reason = edgeMismatch(urls, undefined, blocked.url, blocker.url) ??
    edgeMismatch(
      urls,
      (await readBlocking(client, blocker.ref)).map((issue) => issue.url),
      blocked.url,
      blocker.url,
    );
  if (reason !== undefined) {
    throw unconfirmed(operation, reason);
  }
  return wrote;
}

/**
 * Removes `blocker` from the native Blocked by of `blocked`
 * (`DELETE …/issues/{n}/dependencies/blocked_by/{issue_id}` with the blocker's REST
 * id). An edge already gone is not written; a 4xx (such as a 404 for an edge removed
 * meanwhile) is recovered by reading the edge back. Both directions must read back as
 * gone: `blocked`'s Blocked by lacks `blocker`, and `blocker`'s blocking lacks
 * `blocked`; otherwise `GITHUB_WRITE_UNCONFIRMED`. Returns whether it wrote.
 */
export async function removeBlockedBy(
  client: ActingClient,
  blocked: Omit<IssueHandle, "id">,
  blocker: IssueHandle,
): Promise<boolean> {
  const operation = `remove ${blocker.url} from the Blocked by of ${blocked.url}`;
  const present = async () =>
    (await readIssueRecord(client, blocked.ref)).blockedBy.some((issue) =>
      sameText(issue.url, blocker.url),
    );
  const confirm = async () => ((await present()) ? undefined : true);
  let wrote = false;
  if (await present()) {
    await write(
      client,
      operation,
      async () => {
        await client.request(`DELETE ${dependencyPath}/{issue_id}`, {
          owner: blocked.ref.owner,
          repo: blocked.ref.repo,
          issue_number: blocked.ref.number,
          issue_id: blocker.id,
        });
        return true;
      },
      { confirm, recover: () => confirm() },
    );
    wrote = true;
  }
  if (await present()) {
    throw unconfirmed(operation, "The Blocked by list still has the blocker");
  }
  const blocking = await readBlocking(client, blocker.ref);
  if (blocking.some((issue) => sameText(issue.url, blocked.url))) {
    throw unconfirmed(operation, "The blocker's blocking list still has the Issue");
  }
  return wrote;
}

/**
 * Adds every login in `logins` that is not yet an Assignee of `issue`
 * (`POST …/assignees`); existing Assignees stay. GitHub silently ignores an Assignee
 * it cannot add, so each login must read back, else `GITHUB_WRITE_UNCONFIRMED`.
 * Returns whether it wrote.
 */
export async function addAssignees(
  client: ActingClient,
  issue: IssueRef,
  logins: readonly string[],
): Promise<boolean> {
  const operation = `add Assignees to ${formatIssue(issue)}`;
  const missing = async () => {
    const { assignees } = await readIssueRecord(client, issue);
    return unassigned(logins, assignees.map((assignee) => assignee.login));
  };
  const absent = await missing();
  if (absent.length === 0) {
    return false;
  }
  await write(
    client,
    operation,
    async () => {
      await client.request("POST /repos/{owner}/{repo}/issues/{issue_number}/assignees", {
        owner: issue.owner,
        repo: issue.repo,
        issue_number: issue.number,
        assignees: absent,
      });
      return true;
    },
    { confirm: async () => ((await missing()).length === 0 ? true : undefined) },
  );
  const left = await missing();
  if (left.length > 0) {
    throw unconfirmed(operation, `GitHub did not assign ${left.join(", ")}`);
  }
  return true;
}

/**
 * Removes every login in `logins` that is still an Assignee of `issue`
 * (`DELETE …/assignees`). GitHub silently ignores a removal it does not allow, so no
 * login may read back, else `GITHUB_WRITE_UNCONFIRMED`. Returns whether it wrote.
 */
export async function removeAssignees(
  client: ActingClient,
  issue: IssueRef,
  logins: readonly string[],
): Promise<boolean> {
  const operation = `remove Assignees from ${formatIssue(issue)}`;
  const present = async () => {
    const { assignees } = await readIssueRecord(client, issue);
    return logins.filter((login) =>
      assignees.some((assignee) => sameText(assignee.login, login)),
    );
  };
  const found = await present();
  if (found.length === 0) {
    return false;
  }
  await write(
    client,
    operation,
    async () => {
      await client.request(
        "DELETE /repos/{owner}/{repo}/issues/{issue_number}/assignees",
        {
          owner: issue.owner,
          repo: issue.repo,
          issue_number: issue.number,
          assignees: found,
        },
      );
      return true;
    },
    { confirm: async () => ((await present()).length === 0 ? true : undefined) },
  );
  const left = await present();
  if (left.length > 0) {
    throw unconfirmed(operation, `GitHub did not remove ${left.join(", ")}`);
  }
  return true;
}

/**
 * Replaces the body of `issue` (`PATCH …/issues/{n}` with `body` only; the repair
 * agent's amendment, #778). Before a re-send `confirm` re-reads the Issue record;
 * afterwards the body must read back exactly, else `GITHUB_WRITE_UNCONFIRMED`.
 */
export async function updateIssueBody(
  client: ActingClient,
  issue: IssueRef,
  body: string,
): Promise<void> {
  const operation = `update the body of ${formatIssue(issue)}`;
  const current = async () => (await readIssueRecord(client, issue)).body === body;
  await write(
    client,
    operation,
    async () => {
      await client.request("PATCH /repos/{owner}/{repo}/issues/{issue_number}", {
        owner: issue.owner,
        repo: issue.repo,
        issue_number: issue.number,
        body,
      });
      return true;
    },
    { confirm: async () => ((await current()) ? true : undefined) },
  );
  if (!(await current())) {
    throw unconfirmed(operation, "The read-back body differs");
  }
}
