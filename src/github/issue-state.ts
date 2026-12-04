// An Issue over REST only: `GET` and `PATCH` of `/repos/{owner}/{repo}/issues/{n}`,
// which a token with only the Issues permission (a runner request's job token) may use,
// to read its state, close it and tell whether it was deleted. Core's other Issue
// writes read the GraphQL Issue record instead (`closeIssueAs`).
import type { GitHubClient } from "./client.ts";
import { read, responseMessage, statusOf } from "./errors.ts";
import { freshReads } from "./read-cache.ts";
import { formatIssue, type IssueRef } from "./repo.ts";
import { write } from "./write.ts";

/** Whether the Issue is `open` or `closed`, read with REST `GET`. */
export async function readIssueState(
  client: GitHubClient,
  issue: IssueRef,
): Promise<string> {
  const { data } = await read(`read the state of ${formatIssue(issue)}`, () =>
    client.request("GET /repos/{owner}/{repo}/issues/{issue_number}", {
      owner: issue.owner,
      repo: issue.repo,
      issue_number: issue.number,
    }),
  );
  return data.state;
}

/**
 * Whether GitHub confirms that the Issue is deleted: REST `GET` answers 410 with a
 * message that says it was deleted. A 410 alone does not prove it, since a repository
 * with Issues disabled answers 410 too. An Issue that reads (open or closed) is not
 * deleted. Nor is a 301 (a transferred Issue or a moved repository) taken for one: it
 * is not followed, so an answer from the new place cannot count. Every other failure,
 * a 404 included (GitHub also gives it to a reader without access), is
 * `GITHUB_READ_FAILED`.
 */
export async function isIssueDeleted(
  client: GitHubClient,
  issue: IssueRef,
): Promise<boolean> {
  try {
    await read(`check whether ${formatIssue(issue)} is deleted`, () =>
      client.request("GET /repos/{owner}/{repo}/issues/{issue_number}", {
        owner: issue.owner,
        repo: issue.repo,
        issue_number: issue.number,
        request: { redirect: "manual" },
      }),
    );
  } catch (error) {
    const { cause } = error as Error;
    const message = responseMessage(cause) ?? "";
    if (statusOf(cause) === 410 && /\bdeleted\b/i.test(message)) {
      return true;
    }
    throw error;
  }
  return false;
}

/**
 * Closes the Issue as not planned with REST `PATCH` through `write()`. Its confirm
 * drops the kept reads (`freshReads`) and reads the state again, so a close that took
 * effect is not sent again; an Issue already closed is left as it is.
 */
export async function closeIssueNotPlanned(
  client: GitHubClient,
  issue: IssueRef,
): Promise<void> {
  const closed = async () => {
    freshReads(client);
    return (await readIssueState(client, issue)) === "closed" ? true : undefined;
  };
  if (await closed()) {
    return;
  }
  await write(
    client,
    `close ${formatIssue(issue)} as not planned`,
    async () => {
      await client.request("PATCH /repos/{owner}/{repo}/issues/{issue_number}", {
        owner: issue.owner,
        repo: issue.repo,
        issue_number: issue.number,
        state: "closed",
        state_reason: "not_planned",
      });
      return true;
    },
    { confirm: closed },
  );
}
