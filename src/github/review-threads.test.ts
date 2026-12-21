import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fakeIssue, fakeIssues } from "../stages/fake-job.test.ts";
import {
  type FakeRequest,
  fakeActor,
  fakeGitHub,
  rejection,
  sequence,
} from "./fake-github.test.ts";
import { GitHubError } from "./errors.ts";
import { guardIssue, IssueClosedError } from "./issue-guard.ts";
import { isWriteRoute } from "./read-cache.ts";
import {
  isCountedComment,
  readReviewThreads,
  replyToThread,
  resolveThread,
  type ReviewThread,
  threadReplyMarker,
} from "./review-threads.ts";

const repo = { owner: "acme", repo: "app" };

function node(id: number, login: string | null, type = "User") {
  return {
    fullDatabaseId: String(id),
    body: `comment ${id}`,
    url: `https://x/${id}`,
    author: login === null ? null : { __typename: type, login },
    pullRequestReview: { fullDatabaseId: "77", body: "Review text." },
  };
}

const page = (nodes: unknown[], endCursor: string | null = null) => ({
  pageInfo: { hasNextPage: endCursor !== null, endCursor },
  nodes,
});

function threadNode(id: string, comments: unknown) {
  const at = { path: "a.ts", line: 2, isResolved: false, isOutdated: false };
  return { id, ...at, comments };
}

const threadsAnswer = (reviewThreads: unknown) => ({
  data: { data: { repository: { pullRequest: { reviewThreads } } } },
});

const queryOf = (request: FakeRequest) =>
  (request.body as { query?: string } | undefined)?.query ?? "";

describe("readReviewThreads", () => {
  it("reads every page of threads and comments and marks bots", async () => {
    const first = page([node(1, "github-advanced-security", "Bot")], "c1");
    const second = {
      ...node(3, null),
      pullRequestReview: null,
    };
    const github = fakeGitHub({
      "POST /graphql": sequence(
        threadsAnswer(page([threadNode("T1", first)], "t1")),
        { data: { data: { node: { comments: page([node(2, "x[bot]", "Bot")]) } } } },
        threadsAnswer(page([threadNode("T2", page([second]))])),
      ),
    });
    const threads = await readReviewThreads(github.client, repo, 7);
    assert.deepEqual(
      threads.map((thread) => thread.comments.map((comment) => comment.author)),
      [["github-advanced-security[bot]", "x[bot]"], [null]],
    );
    assert.deepEqual(threads[0].review, { id: "77", body: "Review text." });
    assert.equal(threads[1].review, null);
    assert.equal(threads[0].comments[0].id, "1");
  });

  it("fails on an answer without threads or thread comments", async () => {
    const empty = fakeGitHub({
      "POST /graphql": { data: { data: { repository: null } } },
    });
    const error = await rejection(readReviewThreads(empty.client, repo, 7));
    assert.match(String(error), /incomplete answer/);
    const cut = fakeGitHub({
      "POST /graphql": (request) =>
        queryOf(request).startsWith("query ReviewThreadComments")
          ? { data: { data: { node: null } } }
          : threadsAnswer(page([threadNode("T1", page([node(1, "a")], "c"))])),
    });
    const short = await rejection(readReviewThreads(cut.client, repo, 7));
    assert.match(String(short), /incomplete answer/);
  });
});

const thread: ReviewThread = {
  id: "T1",
  path: "a.ts",
  line: 2,
  isResolved: false,
  isOutdated: false,
  comments: [{ id: "11", author: "ann", body: "Why?", url: "https://x/11" }],
  review: null,
};

const replyRoute = "POST /repos/acme/app/pulls/7/comments/11/replies";

/** A thread whose comments the returned fake holds; `ann` is a writer. */
function replyWorld() {
  const comments = [node(11, "ann")];
  const post = (request: FakeRequest) => {
    const { body } = request.body as { body: string };
    comments.push({ ...node(12, fakeActor.login), body });
  };
  const github = fakeGitHub({
    "POST /graphql": () => threadsAnswer(page([threadNode("T1", page(comments))])),
    "GET /repos/acme/app/collaborators/ann/permission": {
      data: { permission: "write" },
    },
  });
  return { github, comments, post };
}

const posts = (github: ReturnType<typeof fakeGitHub>) =>
  github.writes().filter((call) => call.path.endsWith("/replies"));

describe("replyToThread", () => {
  it("replies once, after the marker", async () => {
    const { github, comments, post } = replyWorld();
    github.routes.set(replyRoute, (request) => {
      post(request);
      return { status: 201, data: {} };
    });
    await replyToThread(github.client, repo, 7, thread, "Because.");
    await replyToThread(github.client, repo, 7, thread, "Because.");
    assert.equal(posts(github).length, 1);
    assert.equal(comments[1].body, `${threadReplyMarker}\nBecause.`);
    // An outsider's comment after the reply does not make it post again.
    comments.push(node(13, "eve"));
    await replyToThread(github.client, repo, 7, thread, "Because.");
    assert.equal(posts(github).length, 1);
  });

  it("does not send again a reply that arrived", async () => {
    const { github, post } = replyWorld();
    github.routes.set(replyRoute, (request) => {
      post(request);
      return { status: 502, data: {} };
    });
    await replyToThread(github.client, repo, 7, thread, "Because.");
    assert.equal(posts(github).length, 1);
  });

  it("replies in a thread GitHub no longer lists", async () => {
    const github = fakeGitHub({
      "POST /graphql": threadsAnswer(page([])),
      [replyRoute]: { status: 201, data: {} },
    });
    await replyToThread(github.client, repo, 7, thread, "Because.");
    assert.equal(posts(github).length, 1);
  });
});

describe("isCountedComment", () => {
  it("counts the actor, bots and writers only", async () => {
    const { github } = replyWorld();
    const counted = (author: string | null) =>
      isCountedComment(github.client, repo, { ...thread.comments[0], author });
    assert.equal(await counted(fakeActor.login), true);
    assert.equal(await counted("x[bot]"), true);
    assert.equal(await counted("ann"), true);
    assert.equal(await counted("eve"), false);
    assert.equal(await counted(null), false);
  });
});

const resolved = (value: boolean) => ({
  data: { data: { node: { isResolved: value } } },
});
const refused = {
  data: { errors: [{ message: "Resource not accessible by integration" }] },
};
const mutations = (github: ReturnType<typeof fakeGitHub>) =>
  github.calls.filter((call) => queryOf(call).startsWith("mutation"));

describe("resolveThread", () => {
  it("retries a refused mutation and keeps GitHub's message", async () => {
    const github = fakeGitHub({
      "POST /graphql": (request) =>
        queryOf(request).startsWith("mutation") ? refused : resolved(false),
    });
    const error = await rejection(resolveThread(github.client, "T1"));
    assert.ok(error instanceof GitHubError);
    assert.equal(error.code, "GITHUB_WRITE_REJECTED");
    assert.match(error.message, /Resource not accessible by integration/);
    assert.equal(mutations(github).length, 4);
  });

  it("stops once a re-read shows the thread resolved", async () => {
    const github = fakeGitHub({
      "POST /graphql": (request) =>
        queryOf(request).startsWith("mutation") ? refused : resolved(true),
    });
    await resolveThread(github.client, "T1");
    assert.equal(mutations(github).length, 1);
  });
});

describe("a GraphQL mutation", () => {
  it("is a write route", () => {
    const query = "query { a }";
    assert.equal(isWriteRoute("POST /graphql", { query }), false);
    assert.equal(isWriteRoute("POST /graphql", { query: "mutation { a }" }), true);
  });

  it("is refused for an Issue closed during the Job", async () => {
    const { github, main } = fakeIssues(fakeIssue());
    const guarded = await guardIssue(github.client, { ...repo, number: 1 });
    main.state = "closed";
    const error = await rejection(resolveThread(guarded, "T1"));
    assert.ok(error instanceof IssueClosedError, String(error));
    assert.deepEqual(mutations(github), []);
  });
});
