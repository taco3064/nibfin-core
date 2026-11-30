import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { readBaseCd, readBaseHeads } from "./base-cd.ts";
import { readCdRuns } from "./cd-runs.ts";
import { cdSourceOf, connectBot } from "./client.ts";
import {
  type FakeGitHub,
  failure,
  fakeGitHub,
  paged,
  rejection,
  repo,
  testClientOptions,
} from "./fake-github.test.ts";
import { workflowRun } from "./fixtures.test.ts";
import { findCreatedIssue } from "./issue-writes.ts";
import { isWriteSource } from "./pull-request.ts";

const bot = { id: 900, login: "nibfin-app[bot]" };
const runsPath = "GET /repos/acme/app/actions/runs";
const activityPath = "GET /repos/acme/app/activity";

/** The fake's client under the Worker route, with `seenCommit` when given. */
function worker(github: FakeGitHub, seenCommit?: string): FakeGitHub {
  const cd = seenCommit === undefined
    ? { kind: "worker" }
    : { kind: "worker", seenCommit };
  Object.assign(github.client, { cd });
  return github;
}

interface Sent {
  path: string;
  authorization: string | null;
}

/** A fetch answering `GET /apps/{slug}` with `app`, recording each request. */
function appFetch(app: { status?: number; data: unknown }) {
  const sent: Sent[] = [];
  const fetch = (input: string | URL, init?: RequestInit) => {
    const url = new URL(input);
    const headers = new Headers(init?.headers);
    sent.push({ path: url.pathname, authorization: headers.get("authorization") });
    const status = url.pathname.startsWith("/apps/") ? (app.status ?? 200) : 200;
    const body = url.pathname.startsWith("/apps/") ? app.data : { ok: true };
    const response = new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
    Object.defineProperty(response, "url", { value: url.href });
    return Promise.resolve(response);
  };
  return { sent, options: testClientOptions(fetch) };
}

describe("connectBot", () => {
  it("writes as the bot and counts a user owner's comments as its own", async () => {
    let token = "ghs_one";
    const tokens = { current: () => Promise.resolve(token) };
    const { sent, options } = appFetch({
      data: { slug: "nibfin-app", owner: { login: "taco", id: 5, type: "User" } },
    });
    const client = await connectBot(tokens, { bot, seenCommit: "a".repeat(40) }, options);
    assert.deepEqual(client.actor, bot);
    assert.deepEqual(client.ownAuthors, [900, 5]);
    assert.deepEqual(cdSourceOf(client), { kind: "worker", seenCommit: "a".repeat(40) });
    token = "ghs_two";
    await client.request("GET /rate_limit");
    assert.deepEqual(sent, [
      { path: "/apps/nibfin-app", authorization: "token ghs_one" },
      { path: "/rate_limit", authorization: "token ghs_two" },
    ]);
  });

  it("counts only the bot for an organization's App", async () => {
    const tokens = { current: () => Promise.resolve("ghs_one") };
    const owners = [{ id: 9, type: "Organization" }, null, { id: "9", type: "User" }];
    for (const owner of owners) {
      const { options } = appFetch({ data: { slug: "nibfin-app", owner } });
      const client = await connectBot(tokens, { bot }, options);
      assert.deepEqual(client.ownAuthors, [900]);
      assert.deepEqual(client.cd, { kind: "worker" });
    }
  });

  it("fails as a read when the App cannot be read", async () => {
    const tokens = { current: () => Promise.resolve("ghs_one") };
    const { options } = appFetch({ status: 404, data: { message: "Not Found" } });
    const error = await rejection(connectBot(tokens, { bot }, options));
    assert.equal((error as { code: string }).code, "GITHUB_READ_FAILED");
  });

  it("uses no options or log by default", async () => {
    const tokens = { current: () => Promise.reject(new Error("no socket")) };
    const error = await rejection(connectBot(tokens, { bot }));
    assert.equal((error as { code: string }).code, "GITHUB_READ_FAILED");
  });
});

describe("readCdRuns under the Worker route", () => {
  it("counts the runs as known once the merge has a push run", async () => {
    const github = worker(
      fakeGitHub({
        [runsPath]: paged(
          [
            workflowRun(5, {
              name: "Nibfin · events",
              path: ".github/workflows/nibfin.yml",
            }),
          ],
          "workflow_runs",
        ),
      }),
    );
    const cd = await readCdRuns(github.client, repo, "main", "merge-1");
    assert.deepEqual(cd, {
      mergeCommitSha: "merge-1",
      nibfinRunPresent: true,
      route: "worker",
      runs: [],
    });
  });

  it("counts an empty set as known only for the commit whose push woke it", async () => {
    const empty = () => fakeGitHub({ [runsPath]: paged([], "workflow_runs") });
    const unseen = await readCdRuns(worker(empty()).client, repo, "main", "merge-1");
    assert.equal(unseen.nibfinRunPresent, false);
    const other = await readCdRuns(worker(empty(), "x").client, repo, "main", "merge-1");
    assert.equal(other.nibfinRunPresent, false);
    const seenClient = worker(empty(), "merge-1").client;
    const seen = await readCdRuns(seenClient, repo, "main", "merge-1");
    assert.equal(seen.nibfinRunPresent, true);
  });
});

/** An activity item of `main`. */
function activity(after: string, type = "push") {
  return { id: 1, before: "b", after, ref: "refs/heads/main", activity_type: type };
}

describe("readBaseHeads under the Worker route", () => {
  it("lists the branch's ref updates from the activity list, newest first", async () => {
    const github = worker(
      fakeGitHub({
        [activityPath]: {
          data: [
            activity("h3", "pr_merge"),
            activity("h2", "branch_creation"),
            activity("h2", "force_push"),
            activity("h1"),
            activity("h3", "merge_queue_merge"),
          ],
        },
      }),
    );
    const heads = await readBaseHeads(github.client, repo, "main");
    assert.deepEqual(heads, ["h3", "h2", "h1"]);
    const query = github.calls.at(-1)?.query;
    assert.equal(query?.get("ref"), "main");
    assert.equal(query?.get("direction"), "desc");
    assert.equal(query?.get("per_page"), "100");
  });

  it("fails as a read when GitHub fails", async () => {
    const github = worker(fakeGitHub({ [activityPath]: failure(500) }));
    const error = await rejection(readBaseHeads(github.client, repo, "main"));
    assert.equal((error as { code: string }).code, "GITHUB_READ_FAILED");
  });

  it("reads the heads around a red merge without Nibfin's workflow", async () => {
    const github = worker(
      fakeGitHub({
        [activityPath]: { data: [activity("m2"), activity("m1"), activity("m0")] },
        [runsPath]: paged([], "workflow_runs"),
      }),
    );
    const own = {
      mergeCommitSha: "m1",
      nibfinRunPresent: true,
      route: "worker" as const,
      runs: [],
    };
    const compare = "GET /repos/acme/app/compare/m1...m2";
    github.routes.set(compare, { data: { status: "ahead" } });
    const base = await readBaseCd(github.client, repo, "main", own, 1);
    assert.deepEqual(base?.heads, ["m2", "m1", "m0"]);
    assert.equal(base?.newest?.nibfinRunPresent, false);
    assert.equal(base?.previous?.mergeCommitSha, "m0");
  });
});

describe("findCreatedIssue as an App bot", () => {
  it("lists without creator and keeps the bot's own Issues", async () => {
    const issue = (number: number, userId: number | null) => ({
      id: number,
      number,
      html_url: `https://github.com/acme/app/issues/${number}`,
      title: "T",
      body: "B",
      user: userId === null ? null : { id: userId },
    });
    const github = fakeGitHub({
      "GET /repos/acme/app/issues": {
        data: [issue(3, 7), issue(2, null), issue(1, 900)],
      },
    });
    Object.assign(github.client, { actor: bot });
    const found = await findCreatedIssue(github.client, repo, "T", "B");
    assert.equal(found?.ref.number, 1);
    assert.equal(github.calls.at(-1)?.query.get("creator"), null);
  });
});

describe("isWriteSource", () => {
  it("counts an App bot without a read, and a person by permission", async () => {
    const github = fakeGitHub({
      "GET /repos/acme/app/collaborators/ann/permission": {
        data: { permission: "write" },
      },
    });
    assert.equal(await isWriteSource(github.client, repo, "nibfin-plus[bot]"), true);
    assert.equal(github.calls.length, 0);
    assert.equal(await isWriteSource(github.client, repo, "ann"), true);
    assert.equal(await isWriteSource(github.client, repo, "bob"), false);
  });
});
