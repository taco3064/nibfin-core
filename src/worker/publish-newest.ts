// The newest Issues of a repository, read so that one created moments ago is not missed
// (Proposal R14.18): GitHub's listing and search may not show it yet, but a read by its
// number does. So one page of the listing gives a number to start from, and the numbers
// past it are read one by one.
import { call, CallFailed } from "./github.ts";
import { WorkerError } from "./http.ts";
import {
  type GitHubIssue,
  issueOf,
  type Reader,
  readGitHub,
  refusedToken,
  repositoryPath,
} from "./publish-read.ts";

export interface NewestLimits {
  /** How many 404s in a row end the walk; at least 2. */
  gap: number;
  /** The most numbers read one by one. */
  reads: number;
  /** Whether the listed page already holds all that is looked for, so no walk. */
  enough: (page: readonly GitHubIssue[]) => boolean;
}

export interface Newest {
  /** The listed Issues and pull requests, then the Issues read by number. */
  issues: GitHubIssue[];
  /** False when a read failed or `reads` ran out: more Issues may exist. */
  complete: boolean;
}

/** The newest page of the listing, or `undefined` when it could not be read. */
async function newestPage(
  reader: Reader,
  repository: string,
): Promise<GitHubIssue[] | undefined> {
  const path = `${repositoryPath(repository)}/issues?state=all&sort=created` +
    "&direction=desc&per_page=100";
  try {
    const { data } = await readGitHub(reader, path);
    return Array.isArray(data) ? data.map(issueOf) : undefined;
  } catch (error) {
    if (error instanceof WorkerError && error.code === "GITHUB_UNAVAILABLE") {
      return undefined;
    }
    throw error;
  }
}

/**
 * What one number answers: an Issue or pull request of `repository`; `used` for a
 * deleted or transferred one; `unanswered` for a 404, which an unused number gets but a
 * used one may get too; `failed` when the read says nothing.
 */
async function byNumber(
  reader: Reader,
  repository: string,
  number: number,
): Promise<GitHubIssue | "used" | "unanswered" | "failed"> {
  const path = `${repositoryPath(repository)}/issues/${number}`;
  const request = { method: "GET", path, auth: reader.token, answers: [404, 410] };
  try {
    const { status, data } = await call(reader.deps, request);
    if (status === 404) {
      return "unanswered";
    }
    if (status === 410) {
      return "used";
    }
    const issue = issueOf(data);
    if (issue.url === "") {
      return "failed";
    }
    // A transferred Issue redirects to the repository that now holds it.
    const here = `https://github.com/${repository}/`.toLowerCase();
    return issue.url.toLowerCase().startsWith(here) ? issue : "used";
  } catch (error) {
    refusedToken(error);
    if (error instanceof CallFailed) {
      return "failed";
    }
    throw error;
  }
}

export async function newestIssues(
  reader: Reader,
  repository: string,
  { gap, reads, enough }: NewestLimits,
): Promise<Newest> {
  const page = await newestPage(reader, repository);
  if (page === undefined) {
    return { issues: [], complete: false };
  }
  const issues = [...page];
  if (enough(page)) {
    return { issues, complete: true };
  }
  let number = Math.max(0, ...page.map((issue) => issue.number));
  let unanswered = 0;
  for (let read = 0; read < reads && unanswered < gap; read += 1) {
    number += 1;
    const answer = await byNumber(reader, repository, number);
    if (answer === "failed") {
      return { issues, complete: false };
    }
    unanswered = answer === "unanswered" ? unanswered + 1 : 0;
    if (typeof answer !== "string") {
      issues.push(answer);
    }
  }
  return { issues, complete: unanswered >= gap };
}
