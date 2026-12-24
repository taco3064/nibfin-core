import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { GitHubError } from "./errors.ts";
import { failure, fakeGitHub, paged, rejection, repo } from "./fake-github.test.ts";
import { issue as issueJson } from "./fixtures.test.ts";
import { readAssigner, readIssueOrigin } from "./issue-assignment.ts";

const issue = { ...repo, number: 3 };
const events = "GET /repos/acme/app/issues/3/events";
const one = "GET /repos/acme/app/issues/3";

const assigned = (id: number, at: string, assignee: number, assigner?: number) => ({
  id,
  event: "assigned",
  created_at: at,
  assignee: { id: assignee },
  actor: { id: assignee },
  ...(assigner === undefined ? {} : { assigner: { id: assigner } }),
});

describe("readAssigner", () => {
  const read = (items: unknown[]) =>
    readAssigner(fakeGitHub({ [events]: paged(items) }).client, issue, 7);

  it("gives the assigner of the latest assignment across every page", async () => {
    const items = [
      assigned(1, "2026-11-27T01:00:00Z", 7, 7),
      ...Array.from({ length: 100 }, () => ({ event: "commented", id: 2 })),
      assigned(3, "2026-11-27T03:00:00Z", 7, 9),
      assigned(4, "2026-11-27T02:00:00Z", 7, 7),
      assigned(5, "2026-11-27T04:00:00Z", 8, 8),
      { ...assigned(6, "2026-11-27T05:00:00Z", 7, 7), event: "unassigned" },
    ];
    const github = fakeGitHub({ [events]: paged(items) });
    assert.equal(await readAssigner(github.client, issue, 7), 9);
    assert.equal(github.calls.length, 2);
    assert.equal(github.calls[0]?.query.get("per_page"), "100");
  });

  it("breaks a tie in time by the higher event id", async () => {
    const at = "2026-11-27T01:00:00Z";
    assert.equal(await read([assigned(2, at, 7, 9), assigned(1, at, 7, 7)]), 9);
    assert.equal(await read([assigned(1, at, 7, 7), assigned(2, at, 7, 9)]), 9);
  });

  it("tells a missing event from a missing assigner", async () => {
    const other = assigned(1, "2026-11-27T01:00:00Z", 8, 8);
    const nobody = { ...other, assignee: null };
    assert.equal(await read([other, nobody]), "no-event");
    const bare = assigned(2, "2026-11-27T01:00:00Z", 7);
    assert.equal(await read([bare]), "no-assigner");
    assert.equal(await read([{ ...bare, assigner: null }]), "no-assigner");
  });

  it("fails when the events cannot be read", async () => {
    const github = fakeGitHub({ [events]: failure(404) });
    const error = await rejection(readAssigner(github.client, issue, 7));
    assert.ok(error instanceof GitHubError);
    assert.equal(error.code, "GITHUB_READ_FAILED");
  });
});

describe("readIssueOrigin", () => {
  it("reads the author, body, labels and Assignees", async () => {
    const data = {
      ...issueJson(3, { assignees: [{ id: 7, login: "ann" }] }),
      user: { id: 42 },
      body: "Text",
      labels: ["request", { name: "scope" }, {}],
    };
    const github = fakeGitHub({ [one]: { data } });
    assert.deepEqual(await readIssueOrigin(github.client, issue), {
      author: 42,
      body: "Text",
      labels: ["request", "scope", ""],
      assignees: [7],
      pullRequest: false,
    });
  });

  it("reads an Issue without author, body or Assignees, and a pull request", async () => {
    const data = { ...issueJson(3, { pullRequest: true }), user: null, body: null };
    const github = fakeGitHub({ [one]: { data } });
    assert.deepEqual(await readIssueOrigin(github.client, issue), {
      author: null,
      body: "",
      labels: [],
      assignees: [],
      pullRequest: true,
    });
  });

  it("fails when the Issue cannot be read", async () => {
    const github = fakeGitHub({ [one]: failure(404) });
    const error = await rejection(readIssueOrigin(github.client, issue));
    assert.ok(error instanceof GitHubError);
    assert.match(error.message, /read acme\/app#3: read failed \(HTTP 404/);
  });
});
