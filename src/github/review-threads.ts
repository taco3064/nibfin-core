// The review threads of a pull request: reading them with their resolved state,
// replying in one and resolving one. REST has no resolved state, so reading and
// resolving go through GraphQL.
import type { ActingClient, GitHubClient } from "./client.ts";
import { incompleteRead } from "./errors.ts";
import { queryGraphql } from "./issue-query.ts";
import { isWriteSource } from "./pull-request.ts";
import type { Repo } from "./repo.ts";
import { retryIncomplete } from "./retry.ts";
import { write } from "./write.ts";
import { commentMarker } from "./writes.ts";

/** One comment of a review thread. */
export interface ThreadComment {
  /** The comment's database id, a string because GitHub types it as a big integer. */
  id: string;
  /** The author's login, a bot's ending in `[bot]`; `null` for a deleted account. */
  author: string | null;
  body: string;
  url: string;
}

/** One review thread of a pull request. */
export interface ReviewThread {
  id: string;
  path: string;
  /** `null` for a thread on a whole file or an outdated line. */
  line: number | null;
  isResolved: boolean;
  isOutdated: boolean;
  /** All comments, the top-level one first. */
  comments: ThreadComment[];
  /** The review the top-level comment belongs to, if any. */
  review: { id: string; body: string } | null;
}

interface PageInfo {
  hasNextPage: boolean;
  endCursor: string | null;
}

interface CommentNode {
  fullDatabaseId: string | number;
  body: string;
  url: string;
  author: { __typename: string; login: string } | null;
  pullRequestReview: { fullDatabaseId: string | number; body: string } | null;
}

interface CommentPage {
  pageInfo: PageInfo;
  nodes: CommentNode[];
}

interface ThreadNode {
  id: string;
  path: string;
  line: number | null;
  isResolved: boolean;
  isOutdated: boolean;
  comments: CommentPage;
}

const commentsFragment = `fragment ThreadComments on PullRequestReviewCommentConnection {
  pageInfo { hasNextPage endCursor }
  nodes {
    fullDatabaseId
    body
    url
    author { __typename login }
    pullRequestReview { fullDatabaseId body }
  }
}`;

const threadsQuery = `query ReviewThreads(
  $owner: String!
  $repo: String!
  $number: Int!
  $cursor: String
) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      reviewThreads(first: 50, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id
          path
          line
          isResolved
          isOutdated
          comments(first: 100) { ...ThreadComments }
        }
      }
    }
  }
}
${commentsFragment}`;

const moreCommentsQuery = `query ReviewThreadComments($id: ID!, $cursor: String) {
  node(id: $id) {
    ... on PullRequestReviewThread {
      comments(first: 100, after: $cursor) { ...ThreadComments }
    }
  }
}
${commentsFragment}`;

const resolvedQuery = `query ReviewThreadResolved($id: ID!) {
  node(id: $id) {
    ... on PullRequestReviewThread { isResolved }
  }
}`;

const resolveMutation = `mutation ResolveReviewThread($id: ID!) {
  resolveReviewThread(input: { threadId: $id }) {
    thread { isResolved }
  }
}`;

function toComment({ fullDatabaseId, author, body, url }: CommentNode): ThreadComment {
  let login = author?.login ?? null;
  // GraphQL names a bot without the suffix REST and Nibfin know it by.
  if (author?.__typename === "Bot" && !author.login.endsWith("[bot]")) {
    login = `${author.login}[bot]`;
  }
  return { id: String(fullDatabaseId), author: login, body, url };
}

async function allComments(
  client: GitHubClient,
  operation: string,
  thread: ThreadNode,
): Promise<CommentNode[]> {
  const nodes = [...thread.comments.nodes];
  let page = thread.comments.pageInfo;
  while (page.hasNextPage) {
    const data = await queryGraphql<{ node: { comments?: CommentPage } | null }>(
      client,
      operation,
      moreCommentsQuery,
      { id: thread.id, cursor: page.endCursor },
    );
    const more = data.node?.comments;
    if (more === undefined) {
      throw incompleteRead(operation, "GraphQL returned no thread comments");
    }
    nodes.push(...more.nodes);
    page = more.pageInfo;
  }
  return nodes;
}

async function toThread(
  client: GitHubClient,
  operation: string,
  node: ThreadNode,
): Promise<ReviewThread> {
  const comments = await allComments(client, operation, node);
  const review = comments.at(0)?.pullRequestReview ?? null;
  const { id, path, line, isResolved, isOutdated } = node;
  return {
    id,
    path,
    line,
    isResolved,
    isOutdated,
    comments: comments.map(toComment),
    review:
      review === null
        ? null
        : { id: String(review.fullDatabaseId), body: review.body },
  };
}

interface ThreadsData {
  repository: {
    pullRequest: {
      reviewThreads?: { pageInfo: PageInfo; nodes: ThreadNode[] };
    } | null;
  } | null;
}

async function threadPages(
  client: GitHubClient,
  repo: Repo,
  number: number,
  operation: string,
): Promise<ReviewThread[]> {
  const threads: ReviewThread[] = [];
  let cursor: string | null = null;
  do {
    const data: ThreadsData = await queryGraphql(client, operation, threadsQuery, {
      owner: repo.owner,
      repo: repo.repo,
      number,
      cursor,
    });
    const page = data.repository?.pullRequest?.reviewThreads;
    if (page === undefined) {
      throw incompleteRead(operation, "GraphQL returned no review threads");
    }
    for (const node of page.nodes) {
      threads.push(await toThread(client, operation, node));
    }
    cursor = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
  } while (cursor !== null);
  return threads;
}

/**
 * Every review thread of pull request `number`, resolved and outdated ones included,
 * with all their comments.
 */
export async function readReviewThreads(
  client: GitHubClient,
  repo: Repo,
  number: number,
): Promise<ReviewThread[]> {
  const operation = `read review threads of ${repo.owner}/${repo.repo}#${number}`;
  return retryIncomplete(client, operation, () =>
    threadPages(client, repo, number, operation),
  );
}

/**
 * Whether a thread comment counts: the actor wrote it, or a write-capable account did
 * (`isWriteSource`). Anyone may comment on a public repository's pull request, so
 * other comments never drive Nibfin.
 */
export async function isCountedComment(
  client: ActingClient,
  repo: Repo,
  comment: ThreadComment,
): Promise<boolean> {
  const { author } = comment;
  if (author === null) {
    return false;
  }
  return author === client.actor.login || isWriteSource(client, repo, author);
}

/** The marker that starts a reply Nibfin posts in a thread. */
export const threadReplyMarker = commentMarker("thread-reply");

/**
 * Replies `reply` in `thread` of pull request `number`, unless the thread's last
 * counted comment already is that reply of the actor.
 */
export async function replyToThread(
  client: ActingClient,
  repo: Repo,
  number: number,
  thread: ReviewThread,
  reply: string,
): Promise<void> {
  const body = `${threadReplyMarker}\n${reply}`;
  const posted = async () => {
    const threads = await readReviewThreads(client, repo, number);
    const current = threads.find((candidate) => candidate.id === thread.id);
    for (const comment of current?.comments.toReversed() ?? []) {
      if (await isCountedComment(client, repo, comment)) {
        const own = comment.author === client.actor.login;
        return own && comment.body === body ? true : undefined;
      }
    }
    return undefined;
  };
  if (await posted()) {
    return;
  }
  await write(
    client,
    `reply in a review thread of ${repo.owner}/${repo.repo}#${number}`,
    async () => {
      await client.request(
        "POST /repos/{owner}/{repo}/pulls/{pull_number}/comments/{comment_id}/replies",
        {
          owner: repo.owner,
          repo: repo.repo,
          pull_number: number,
          comment_id: Number(thread.comments[0].id),
          body,
        },
      );
      return true;
    },
    { confirm: posted },
  );
}

/** Resolves review thread `id`. */
export async function resolveThread(client: ActingClient, id: string): Promise<void> {
  const operation = `resolve review thread ${id}`;
  await write(
    client,
    operation,
    async () => {
      const answer = await client.request("POST /graphql", {
        query: resolveMutation,
        variables: { id },
      });
      const data = answer.data as { errors?: Array<{ message?: string }> };
      const { errors } = data;
      if (errors !== undefined) {
        // GitHub answered, so the failure is a rejection that `write` may retry.
        throw Object.assign(new Error(errors[0]?.message), {
          status: 200,
          response: { data },
        });
      }
      return true;
    },
    {
      confirm: async () => {
        const read = await queryGraphql<{ node: { isResolved?: boolean } | null }>(
          client,
          operation,
          resolvedQuery,
          { id },
        );
        return read.node?.isResolved === true ? true : undefined;
      },
    },
  );
}
