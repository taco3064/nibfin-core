// Shared test support: review threads of a fake pull request, answering the GraphQL
// reads and the resolve mutation, and the REST reply. It holds no tests of its own.
import {
  fakeActor,
  type FakeGitHub,
  type FakeRequest,
  type FakeResponse,
} from "../github/fake-github.test.ts";

export interface FakeThreadComment {
  id: number;
  /** A login as GraphQL gives it: a bot's without `[bot]`. */
  author: string;
  bot?: boolean;
  body: string;
}

export interface FakeThread {
  id: string;
  path: string;
  line: number | null;
  resolved: boolean;
  outdated?: boolean;
  comments: FakeThreadComment[];
  review?: { id: number; body: string };
}

let nextId = 9000;

/** A comment of a thread; `bot` for a GitHub App's. */
export function threadComment(
  author: string,
  body: string,
  bot = false,
): FakeThreadComment {
  nextId += 1;
  return { id: nextId, author, bot, body };
}

export function fakeThread(
  id: string,
  comments: FakeThreadComment[],
  overrides: Partial<FakeThread> = {},
): FakeThread {
  return { id, path: "widget.txt", line: 1, resolved: false, comments, ...overrides };
}

export const commentUrl = (id: number) =>
  `https://github.com/acme/app/pull/7#discussion_r${id}`;

function commentNode(thread: FakeThread, comment: FakeThreadComment) {
  const { review } = thread;
  return {
    fullDatabaseId: String(comment.id),
    body: comment.body,
    url: commentUrl(comment.id),
    author: { __typename: comment.bot ? "Bot" : "User", login: comment.author },
    pullRequestReview:
      review === undefined
        ? null
        : { fullDatabaseId: String(review.id), body: review.body },
  };
}

const lastPage = { hasNextPage: false, endCursor: null };

/** The answer to a review-thread GraphQL request; `undefined` for any other. */
export function answerThreads(
  threads: FakeThread[],
  request: FakeRequest,
): FakeResponse | undefined {
  const { query, variables } = request.body as {
    query: string;
    variables: { id: string };
  };
  const found = () => threads.find((thread) => thread.id === variables.id)!;
  if (query.startsWith("query ReviewThreads(")) {
    const nodes = threads.map((thread) => ({
      id: thread.id,
      path: thread.path,
      line: thread.line,
      isResolved: thread.resolved,
      isOutdated: thread.outdated === true,
      comments: {
        pageInfo: lastPage,
        nodes: thread.comments.map((comment) => commentNode(thread, comment)),
      },
    }));
    const reviewThreads = { pageInfo: lastPage, nodes };
    return { data: { data: { repository: { pullRequest: { reviewThreads } } } } };
  }
  if (query.startsWith("query ReviewThreadResolved")) {
    return { data: { data: { node: { isResolved: found().resolved } } } };
  }
  if (query.startsWith("mutation ResolveReviewThread")) {
    found().resolved = true;
    const resolveReviewThread = { thread: { isResolved: true } };
    return { data: { data: { resolveReviewThread } } };
  }
  return undefined;
}

/** Routes the replies of pull request 7, which the actor writes. */
export function routeReplies(github: FakeGitHub, threads: () => FakeThread[]) {
  const get = github.routes.get.bind(github.routes);
  github.routes.get = (key: string) => {
    const path = /^POST \/repos\/acme\/app\/pulls\/7\/comments\/(\d+)\/replies$/;
    const reply = path.exec(key);
    if (reply === null) {
      return get(key);
    }
    return (request) => {
      const top = Number(reply[1]);
      const thread = threads().find((candidate) => candidate.comments[0].id === top)!;
      const { body } = request.body as { body: string };
      thread.comments.push(threadComment(fakeActor.login, body));
      return { status: 201, data: {} };
    };
  };
}
