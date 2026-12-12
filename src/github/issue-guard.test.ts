import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fakeIssue, type FakeIssue, fakeIssues } from "../stages/fake-job.test.ts";
import { trackProgress, untracked } from "../stages/progress.ts";
import { failure, rejection } from "./fake-github.test.ts";
import { GitHubError } from "./errors.ts";
import { guardIssue, IssueClosedError, reporting } from "./issue-guard.ts";
import { closeIssueAs, setLabels, upsertMarkedComment } from "./writes.ts";

const issue = { owner: "acme", repo: "app", number: 1 };
const issueRoute = "GET /repos/acme/app/issues/1";
const comment = "POST /repos/{owner}/{repo}/issues/{issue_number}/comments";
const update = "PATCH /repos/{owner}/{repo}/issues/{issue_number}";

async function guarded(
  overrides: Partial<FakeIssue> = {},
  options: { ownIssueOnly?: boolean } = {},
) {
  const issues = fakeIssues(fakeIssue(overrides));
  const { github, main } = issues;
  github.routes.set("PATCH /repos/acme/app/issues/1", (request) => {
    main.state = (request.body as { state?: "closed" }).state ?? main.state;
    return { data: {} };
  });
  const client = await guardIssue(github.client, issue, options);
  const sent = () =>
    github.calls.filter((call) => call.method !== "GET" && call.path !== "/graphql");
  const say = (number = 1) =>
    client.request(comment, { ...issue, issue_number: number, body: "Hello" });
  return { issues, github, main, client, sent, say };
}

async function refused(run: Promise<unknown>): Promise<IssueClosedError> {
  const error = await rejection(run);
  assert.ok(error instanceof IssueClosedError);
  assert.equal(error.code, "ISSUE_CLOSED");
  return error;
}

describe("guardIssue", () => {
  it("writes while the Issue is open and refuses once it is closed", async () => {
    const t = await guarded();
    await t.say();
    t.main.state = "closed";
    const error = await refused(t.say());
    assert.match(error.message, /acme\/app#1 was closed while the Job ran/);
    await refused(t.say(7));
    assert.equal(t.sent().length, 1);
  });

  it("guards nothing for an Issue already closed when the Job started", async () => {
    const t = await guarded({ state: "closed" });
    await t.say();
    t.client.issueGuard?.stopIfClosed("closed");
    assert.equal(t.sent().length, 1);
  });

  it("sends nothing and does not retry when the state cannot be read", async () => {
    const t = await guarded();
    t.github.routes.set(issueRoute, failure(502));
    const error = await rejection(setLabels(t.client, issue, { add: ["pending"] }));
    assert.ok(error instanceof GitHubError);
    assert.equal(error.code, "GITHUB_READ_FAILED");
    assert.deepEqual(t.sent(), []);
  });

  it("passes writes to other Issues with ownIssueOnly", async () => {
    const t = await guarded({}, { ownIssueOnly: true });
    t.main.state = "closed";
    await rejection(
      t.client.request("POST /repos/{owner}/{repo}/issues", { ...issue, title: "A" }),
    );
    await rejection(t.say(2));
    assert.equal(t.sent().length, 2);
    await refused(t.say());
    assert.equal(t.sent().length, 2);
  });

  it("ends with the Job's own close", async () => {
    const t = await guarded();
    await closeIssueAs(t.client, issue, "completed");
    await t.say();
    await closeIssueAs(t.client, issue, "completed");
    t.client.issueGuard?.stopIfClosed("closed");
    assert.equal(t.sent().length, 2);
  });

  it("stays on after a refused close and after closing another Issue", async () => {
    const t = await guarded();
    t.github.routes.set("PATCH /repos/acme/app/issues/1", failure(422));
    const close = { ...issue, issue_number: 1, state: "closed" as const };
    await rejection(t.client.request(update, close));
    await rejection(t.client.request(update, { ...close, issue_number: 2 }));
    t.main.state = "closed";
    await refused(t.say());
  });

  it("stays off after a close whose outcome is unknown", async () => {
    const t = await guarded();
    t.github.routes.set("PATCH /repos/acme/app/issues/1", failure(502));
    const close = { ...issue, issue_number: 1, state: "closed" as const };
    await rejection(t.client.request(update, close));
    t.main.state = "closed";
    await t.say();
  });

  it("stops a quiet end and a close someone else made", async () => {
    const t = await guarded();
    t.client.issueGuard?.stopIfClosed("open");
    t.main.state = "closed";
    assert.throws(() => t.client.issueGuard?.stopIfClosed("closed"), IssueClosedError);
    const tracked = trackProgress(t.client).client;
    await refused(closeIssueAs(tracked, issue, "completed"));
    await refused(upsertMarkedComment(untracked(tracked), issue, "usage", "x"));
    assert.deepEqual(t.sent(), []);
  });

  it("refuses the re-send of a write after a close", async () => {
    const t = await guarded();
    const route = "POST /repos/acme/app/issues/1/comments";
    t.github.routes.set(route, () => {
      t.main.state = "closed";
      return failure(502);
    });
    await refused(upsertMarkedComment(t.client, issue, "review", "x"));
    assert.equal(t.sent().length, 1);
  });
});

describe("guardIssue's client", () => {
  it("keeps what the Job's client carries and passes a bare read", async () => {
    const { github } = fakeIssues(fakeIssue());
    const carried = { ownAuthors: [], cd: { workflows: [] } };
    const given = { ...github.client, ...carried } as unknown as typeof github.client;
    const client = await guardIssue(given, issue);
    assert.equal(client.cd, carried.cd);
    assert.equal(client.ownAuthors, carried.ownAuthors);
    await rejection(client.request("GET /nowhere"));
    assert.equal(github.calls.at(-1)?.path, "/nowhere");
  });
});

describe("reporting", () => {
  it("keeps the replaced error of a closed Issue, and other errors as they are",
    async () => {
      const original = new Error("the first failure");
      const closed = new IssueClosedError(issue);
      const error = await refused(reporting(original, () => Promise.reject(closed)));
      assert.equal(error.cause, original);
      const other = new Error("other");
      assert.equal(
        await rejection(reporting(original, () => Promise.reject(other))),
        other,
      );
      assert.equal(await reporting(original, () => Promise.resolve(1)), 1);
    });
});
