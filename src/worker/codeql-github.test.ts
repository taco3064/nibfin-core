import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  addAssignee,
  addRequestLabel,
  alertToken,
  deliveryOf,
  isAssignable,
  openIssues,
  ownerUser,
  readIssue,
  type Repository,
} from "./codeql-github.ts";
import { appConfig, fakeDeps, type Reply } from "./fake-worker.test.ts";

const sha = "a".repeat(40);

function repository(routes: Record<string, Reply>) {
  const deps = fakeDeps(routes);
  const at: Repository = { deps, token: "ghs_alerts", repo: "acme/app" };
  return { at, deps };
}

const pull = (number: number, ref: string, merged: string | null) =>
  ({ number, merged_at: merged, head: { ref } });

describe("the calls that file CodeQL alerts", () => {
  it("narrow the token to one repository and three permissions", async () => {
    const deps = fakeDeps({
      "POST /app/installations/42/access_tokens":
        { status: 201, body: { token: "ghs_a", expires_at: "2026-12-21T00:00:00Z" } },
    });
    assert.equal(await alertToken(deps, appConfig, 42, "acme/app"), "ghs_a");
    assert.deepEqual(deps.calls[0].body, {
      repositories: ["app"],
      permissions: { issues: "write", pull_requests: "read", metadata: "read" },
    });
  });

  it("take the pull request merged last whose branch names an Issue", async () => {
    const early = "2026-12-01T00:00:00Z";
    const late = "2026-12-02T00:00:00Z";
    const { at } = repository({
      [`GET /repos/acme/app/commits/${sha}/pulls`]: {
        status: 200,
        body: [
          pull(1, "nibfin/issue-10", early),
          pull(2, "nibfin/issue-11", late),
          pull(3, "nibfin/issue-12", late),
          pull(4, "feature", "2026-12-09T00:00:00Z"),
          pull(5, "nibfin/issue-13", null),
        ],
      },
    });
    assert.deepEqual(await deliveryOf(at, sha),
      { pull: 3, issue: 12, mergedAt: Date.parse(late) });
  });

  it("find no delivery for a commit GitHub does not know", async () => {
    for (const status of [404, 422]) {
      const { at, deps } = repository({
        [`GET /repos/acme/app/commits/${sha}/pulls`]: { status },
      });
      assert.equal(await deliveryOf(at, sha), undefined);
      assert.equal(deps.calls.length, 1);
    }
  });

  it("read an Issue, or none when it is gone", async () => {
    for (const status of [404, 410]) {
      const { at } = repository({ "GET /repos/acme/app/issues/5": { status } });
      assert.equal(await readIssue(at, 5), undefined);
    }
    const body = { number: 5, title: "T", state: "open", user: { type: "Bot" } };
    const { at } = repository({
      "GET /repos/acme/app/issues/5": { status: 200, body },
    });
    const issue = await readIssue(at, 5);
    assert.equal(issue?.bot, true);
    assert.equal(issue?.body, "");
  });

  it("say which logins can be assigned and who owns the repository", async () => {
    const { at } = repository({
      "GET /repos/acme/app/assignees/ann": { status: 204 },
      "GET /repos/acme/app/assignees/bob": { status: 404 },
      "GET /repos/acme/app": {
        status: 200, body: { owner: { login: "ann", type: "User" } },
      },
    });
    assert.equal(await isAssignable(at, "ann"), true);
    assert.equal(await isAssignable(at, "bob"), false);
    assert.equal(await ownerUser(at), "ann");
    const organization = repository({
      "GET /repos/acme/app": {
        status: 200, body: { owner: { login: "acme", type: "Organization" } },
      },
    });
    assert.equal(await ownerUser(organization.at), undefined);
  });

  it("retry a failed call and then name the token's failure", async () => {
    const { at, deps } = repository({});
    const failed = { code: "GITHUB_UNAVAILABLE" };
    await assert.rejects(openIssues(at, 1, "request"), failed);
    await assert.rejects(addAssignee(at, 1, "ann"), failed);
    await assert.rejects(addRequestLabel(at, 1), failed);
    assert.equal(deps.calls.length, 12);
    assert.match(deps.calls[0].query, /labels=request&per_page=100&page=1/);
  });
});
