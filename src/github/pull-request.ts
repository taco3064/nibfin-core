import { type PullRequestSummary, summarizePullRequest } from "./branches.ts";
import type { GitHubClient } from "./client.ts";
import {
  absentProbe,
  graphqlFailure,
  incompleteRead,
  read,
  readOptional,
} from "./errors.ts";
import type { Repo } from "./repo.ts";
import { retryIncomplete } from "./retry.ts";

/** A pull request with GitHub's view of whether it can be merged. */
export interface PullRequestDetail extends PullRequestSummary {
  /** `null` while GitHub computes it in the background. */
  mergeable: boolean | null;
  /** Such as `clean`, `blocked`, `behind`, `dirty`, `unstable` or `unknown`. */
  mergeableState: string;
  title: string;
  /** Lines added and removed, and files changed, as only this read reports them. */
  additions: number;
  deletions: number;
  changedFiles: number;
}

/** One pull request by number, with `mergeable`, its title and its size. */
export async function readPullRequest(
  client: GitHubClient,
  repo: Repo,
  number: number,
): Promise<PullRequestDetail> {
  const { data } = await read(
    `read pull request ${repo.owner}/${repo.repo}#${number}`,
    () =>
      client.request("GET /repos/{owner}/{repo}/pulls/{pull_number}", {
        ...repo,
        pull_number: number,
      }),
  );
  return {
    ...summarizePullRequest(data),
    mergeable: data.mergeable,
    mergeableState: data.mergeable_state,
    title: data.title,
    additions: data.additions,
    deletions: data.deletions,
    changedFiles: data.changed_files,
  };
}

/** The SHAs of a pull request's current commits, oldest first. */
export async function readPullRequestCommits(
  client: GitHubClient,
  repo: Repo,
  number: number,
): Promise<string[]> {
  const commits = await read(
    `list commits of pull request ${repo.owner}/${repo.repo}#${number}`,
    () =>
      client.paginate("GET /repos/{owner}/{repo}/pulls/{pull_number}/commits", {
        ...repo,
        pull_number: number,
        per_page: 100,
      }),
  );
  return commits.map((commit) => commit.sha);
}

/**
 * The file names a pull request changes (`GET …/pulls/{n}/files`, all pages; GitHub
 * lists at most 3000 files).
 */
export async function readPullRequestFiles(
  client: GitHubClient,
  repo: Repo,
  number: number,
): Promise<string[]> {
  const files = await read(
    `list files of pull request ${repo.owner}/${repo.repo}#${number}`,
    () =>
      client.paginate("GET /repos/{owner}/{repo}/pulls/{pull_number}/files", {
        ...repo,
        pull_number: number,
        per_page: 100,
      }),
  );
  return files.map((file) => file.filename);
}

/** A reviewer's latest submitted review that approved, dismissed or requested changes. */
export interface LatestReview {
  id: number;
  login: string;
  /** Such as `APPROVED`, `CHANGES_REQUESTED` or `DISMISSED`. */
  state: string;
  /** The head the review was submitted on; `null` when GitHub has none. */
  commitId: string | null;
  url: string;
  /** The review's text; empty when it has none. */
  body: string;
}

/**
 * Each reviewer's latest review (all pages, ordered by id), one per user id: plain
 * comments, unsubmitted (`PENDING`) reviews and reviews without a user do not count.
 */
export async function readLatestReviews(
  client: GitHubClient,
  repo: Repo,
  number: number,
): Promise<LatestReview[]> {
  const reviews = await read(
    `list reviews of pull request ${repo.owner}/${repo.repo}#${number}`,
    () =>
      client.paginate("GET /repos/{owner}/{repo}/pulls/{pull_number}/reviews", {
        ...repo,
        pull_number: number,
        per_page: 100,
      }),
  );
  const latest = new Map<number, LatestReview>();
  for (const review of reviews.toSorted((a, b) => a.id - b.id)) {
    const { user, state } = review;
    if (user && state !== "COMMENTED" && state !== "PENDING") {
      latest.set(user.id, {
        id: review.id,
        login: user.login,
        state,
        commitId: review.commit_id ?? null,
        url: review.html_url,
        body: review.body ?? "",
      });
    }
  }
  return [...latest.values()];
}

/**
 * How many reviewers approved: each reviewer's latest approving, dismissed or
 * change-requesting review counts, plain comments do not.
 */
export async function readApprovalCount(
  client: GitHubClient,
  repo: Repo,
  number: number,
): Promise<number> {
  const reviews = await readLatestReviews(client, repo, number);
  return reviews.filter((review) => review.state === "APPROVED").length;
}

/** An inline comment of a review. */
export interface ReviewComment {
  path: string;
  /** `null` for a comment on a whole file or an outdated line. */
  line: number | null;
  body: string;
  url: string;
}

/** The inline comments of one review of a pull request (all pages). */
export async function readReviewComments(
  client: GitHubClient,
  repo: Repo,
  number: number,
  reviewId: number,
): Promise<ReviewComment[]> {
  const where = `${repo.owner}/${repo.repo}#${number}`;
  const comments = await read(`list comments of review ${reviewId} of ${where}`, () =>
    client.paginate(
      "GET /repos/{owner}/{repo}/pulls/{pull_number}/reviews/{review_id}/comments",
      { ...repo, pull_number: number, review_id: reviewId, per_page: 100 },
    ),
  );
  return comments.map((comment) => ({
    path: comment.path,
    line: comment.line ?? null,
    body: comment.body,
    url: comment.html_url,
  }));
}

/** The users (logins) and teams (slugs) a pull request still asks for a review. */
export interface RequestedReviewers {
  users: string[];
  teams: string[];
}

/** A pull request's requested reviewers; a submitted review removes its reviewer. */
export async function readRequestedReviewers(
  client: GitHubClient,
  repo: Repo,
  number: number,
): Promise<RequestedReviewers> {
  const { data } = await read(
    `read requested reviewers of ${repo.owner}/${repo.repo}#${number}`,
    () =>
      client.request(
        "GET /repos/{owner}/{repo}/pulls/{pull_number}/requested_reviewers",
        { ...repo, pull_number: number },
      ),
  );
  return {
    users: data.users.map((user) => user.login),
    teams: data.teams.map((team) => team.slug),
  };
}

/**
 * The collaborator permission of `login` on the repository as GitHub states it
 * (`admin`, `write`, `read` or `none`; `maintain` reads as `write`). A 404 (not a
 * collaborator) is `none`; any other failure is `GITHUB_READ_FAILED`.
 */
export async function readCollaboratorPermission(
  client: GitHubClient,
  repo: Repo,
  login: string,
): Promise<string> {
  const answer = await readOptional(
    `read the permission of ${login} on ${repo.owner}/${repo.repo}`,
    () =>
      client.request("GET /repos/{owner}/{repo}/collaborators/{username}/permission", {
        ...repo,
        username: login,
        request: absentProbe,
      }),
  );
  return answer?.data.permission ?? "none";
}

/** Whether a collaborator permission gives write access: `admin` or `write`. */
export function isWritePermission(permission: string): boolean {
  return permission === "admin" || permission === "write";
}

/**
 * Whether `login` has write access to the repository: its collaborator permission
 * (`readCollaboratorPermission`) is `admin` or `write`. A 404 (not a collaborator) is
 * no access; any other failure is `GITHUB_READ_FAILED`.
 */
export async function hasWritePermission(
  client: GitHubClient,
  repo: Repo,
  login: string,
): Promise<boolean> {
  return isWritePermission(await readCollaboratorPermission(client, repo, login));
}

const forcePushQuery = `query(
  $owner: String!
  $repo: String!
  $number: Int!
  $cursor: String
) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      timelineItems(
        itemTypes: [HEAD_REF_FORCE_PUSHED_EVENT]
        first: 100
        after: $cursor
      ) {
        pageInfo { hasNextPage endCursor }
        nodes { ... on HeadRefForcePushedEvent { beforeCommit { oid } } }
      }
    }
  }
}`;

interface ForcePushPage {
  data?: {
    repository?: {
      pullRequest?: {
        timelineItems?: {
          pageInfo: { hasNextPage: boolean; endCursor: string | null };
          nodes: Array<{ beforeCommit?: { oid: string } | null } | null>;
        };
      } | null;
    } | null;
  };
  errors?: unknown[];
}

/**
 * The heads a pull request had right before each force push, from GraphQL
 * `HeadRefForcePushedEvent.beforeCommit`, all pages. A force push removes those heads
 * from the pull request's commit list; GitHub's timeline keeps them. A missing
 * timeline is an incomplete answer: `retryIncomplete` retries every page.
 */
export async function readForcePushedHeads(
  client: GitHubClient,
  repo: Repo,
  number: number,
): Promise<string[]> {
  const operation = `read force pushes of ${repo.owner}/${repo.repo}#${number}`;
  return retryIncomplete(client, operation, () =>
    forcePushedHeads(client, repo, number, operation),
  );
}

async function forcePushedHeads(
  client: GitHubClient,
  repo: Repo,
  number: number,
  operation: string,
): Promise<string[]> {
  const heads: string[] = [];
  let cursor: string | null = null;
  do {
    const answer = await read(operation, () =>
      client.request("POST /graphql", {
        query: forcePushQuery,
        variables: { ...repo, number, cursor },
      }),
    );
    const page = (answer.data as ForcePushPage).data?.repository?.pullRequest;
    const items = page?.timelineItems;
    const { errors } = answer.data as ForcePushPage;
    if (errors !== undefined) {
      // The request hook already retried this answer (R4.37); it is not retried again.
      throw graphqlFailure(operation, errors);
    }
    if (items === undefined) {
      throw incompleteRead(operation, "GraphQL returned no timeline");
    }
    heads.push(...items.nodes.flatMap((node) => node?.beforeCommit?.oid ?? []));
    cursor = items.pageInfo.hasNextPage ? items.pageInfo.endCursor : null;
  } while (cursor !== null);
  return heads;
}

/**
 * The commits of `head` that `base` does not have (`GET …/compare/{base}...{head}`,
 * at most the 250 GitHub returns), or `undefined` when GitHub no longer has `head`.
 */
export async function readCommitsAhead(
  client: GitHubClient,
  repo: Repo,
  base: string,
  head: string,
): Promise<string[] | undefined> {
  const where = `${repo.owner}/${repo.repo} ${base}...${head}`;
  const answer = await readOptional(`compare ${where}`, () =>
    client.request("GET /repos/{owner}/{repo}/compare/{basehead}", {
      ...repo,
      basehead: `${base}...${head}`,
      request: absentProbe,
    }),
  );
  return answer?.data.commits.map((commit) => commit.sha);
}

/** A pull request GitHub associates with a commit. */
export interface CommitPullRequest {
  number: number;
  title: string;
  url: string;
  /** The description; empty when it has none. */
  body: string;
}

/**
 * The pull requests GitHub associates with commit `sha`, with their descriptions
 * (`GET …/commits/{sha}/pulls`, all pages).
 */
export async function readCommitPullRequests(
  client: GitHubClient,
  repo: Repo,
  sha: string,
): Promise<CommitPullRequest[]> {
  const pulls = await read(
    `list pull requests of commit ${repo.owner}/${repo.repo}@${sha}`,
    () =>
      client.paginate("GET /repos/{owner}/{repo}/commits/{commit_sha}/pulls", {
        ...repo,
        commit_sha: sha,
        per_page: 100,
      }),
  );
  return pulls.map((pull) => ({
    number: pull.number,
    title: pull.title,
    url: pull.html_url,
    body: pull.body ?? "",
  }));
}

/**
 * The merged pull requests whose `merge_commit_sha` is `sha` (#771). GitHub's
 * `GET …/commits/{sha}/pulls` names only the pull request that introduced a commit,
 * so a second pull request merged to the same commit (main did not move) is found
 * here: the closed pull requests, most recently updated first, page by page, up to
 * the first page that reaches one updated before the commit's committer date (any
 * pull request merged to `sha` was merged, so updated, after the commit existed).
 */
export async function readPullRequestsMergedAt(
  client: GitHubClient,
  repo: Repo,
  sha: string,
): Promise<MergedPullRequest[]> {
  const name = `${repo.owner}/${repo.repo}`;
  const { data: commit } = await read(`read commit ${name}@${sha}`, () =>
    client.request("GET /repos/{owner}/{repo}/git/commits/{commit_sha}", {
      ...repo,
      commit_sha: sha,
    }),
  );
  const since = Date.parse(commit.committer.date);
  return readMergedPullRequests(client, repo, new Set([sha]), since);
}

/** A merged pull request and when it was merged. */
export interface MergedPullRequest extends PullRequestSummary {
  /** In epoch milliseconds. */
  mergedAt: number;
}

/**
 * The merged pull requests whose `merge_commit_sha` is one of `shas`: the closed pull
 * requests, most recently updated first, up to the first page that reaches one updated
 * before `since` (the oldest committer date of those commits, in epoch milliseconds).
 */
export async function readMergedPullRequests(
  client: GitHubClient,
  repo: Repo,
  shas: ReadonlySet<string>,
  since: number,
): Promise<MergedPullRequest[]> {
  const name = `${repo.owner}/${repo.repo}`;
  const pulls = await read(`list closed pull requests of ${name}`, () =>
    client.paginate(
      "GET /repos/{owner}/{repo}/pulls",
      {
        ...repo,
        state: "closed",
        sort: "updated",
        direction: "desc",
        per_page: 100,
      },
      (response, done) => {
        if (response.data.some((pull) => Date.parse(pull.updated_at) < since)) {
          done();
        }
        return response.data;
      },
    ),
  );
  return pulls
    .filter((pull) => pull.merged_at !== null && shas.has(pull.merge_commit_sha!))
    .map((pull) => ({
      ...summarizePullRequest(pull),
      mergedAt: Date.parse(pull.merged_at!),
    }));
}

/**
 * Whether `login` counts as a write-capable source of an Issue or event (Proposal
 * R3.56): a GitHub App bot (`<slug>[bot]`) acts on the repository only through its
 * installation there, such as a plugin the user installed, so it counts without a
 * read (GitHub answers `none` for a bot's collaborator permission). Any other login
 * needs `hasWritePermission`.
 */
export async function isWriteSource(
  client: GitHubClient,
  repo: Repo,
  login: string,
): Promise<boolean> {
  return login.endsWith("[bot]") || hasWritePermission(client, repo, login);
}
