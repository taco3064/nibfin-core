// What one REST read of an Issue (`GET /repos/{owner}/{repo}/issues/{n}`) tells:
// whether it is closed, or deleted (only REST tells that: it answers 410).
import type { GitHubClient } from "./client.ts";
import { read, responseMessage, statusOf } from "./errors.ts";
import { formatIssue, type IssueRef } from "./repo.ts";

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
 * Whether the Issue is closed now, by one REST `GET`. A 301 (a transferred Issue or a
 * moved repository) is not followed and does not count as closed; a read that fails is
 * `GITHUB_READ_FAILED`.
 */
export async function isIssueClosed(
  client: GitHubClient,
  issue: IssueRef,
): Promise<boolean> {
  const { data } = await read(`read the state of ${formatIssue(issue)}`, () =>
    client.request("GET /repos/{owner}/{repo}/issues/{issue_number}", {
      owner: issue.owner,
      repo: issue.repo,
      issue_number: issue.number,
      request: { redirect: "manual" },
    }),
  );
  return (data as { state?: unknown }).state === "closed";
}
