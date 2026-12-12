import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fakeActor, fakeGitHub, paged } from "../github/fake-github.test.ts";
import { isWriteRoute } from "../github/index.ts";
import { trackProgress } from "./progress.ts";

describe("trackProgress", () => {
  it("counts writes of its client, not reads or GraphQL queries", async () => {
    const github = fakeGitHub({
      "GET /repos/acme/app": { data: {} },
      "GET /repos/acme/app/issues": paged([]),
      "POST /graphql": { data: { data: {} } },
      "POST /repos/acme/app/issues/1/comments": { status: 201, data: {} },
    });
    const progress = trackProgress(github.client);
    assert.equal(progress.client.actor, github.client.actor);
    assert.deepEqual(progress.client.actor, fakeActor);
    const repo = { owner: "acme", repo: "app" };
    await progress.client.request("GET /repos/{owner}/{repo}", repo);
    await progress.client.paginate("GET /repos/{owner}/{repo}/issues", repo);
    await progress.client.request("POST /graphql", { query: "query { x }" });
    assert.equal(progress.progressed, false);
    await progress.client.request(
      "POST /repos/{owner}/{repo}/issues/{issue_number}/comments",
      { ...repo, issue_number: 1, body: "x" },
    );
    assert.equal(progress.progressed, true);
  });

  it("keeps the Worker-route own authors and CD source of its client", () => {
    const client = Object.assign(fakeGitHub().client, {
      ownAuthors: [42, 7001],
      cd: { kind: "worker" as const, seenCommit: "a".repeat(40) },
    });
    const wrapped = trackProgress(client).client;
    assert.deepEqual(wrapped.ownAuthors, [42, 7001]);
    assert.deepEqual(wrapped.cd, client.cd);
    const plain = trackProgress(fakeGitHub().client).client;
    assert.equal("ownAuthors" in plain || "cd" in plain, false);
  });

  it("records a push or a moved head by mark", () => {
    const progress = trackProgress(fakeGitHub().client);
    progress.mark();
    assert.equal(progress.progressed, true);
  });

  it("classifies routes given as strings or objects", () => {
    assert.equal(isWriteRoute("PATCH /repos/{owner}/{repo}/issues/{issue_number}"), true);
    assert.equal(isWriteRoute({ method: "PUT", url: "/x" }), true);
    assert.equal(isWriteRoute({ method: "GET", url: "/x" }), false);
    assert.equal(isWriteRoute({ url: "/x" }), false);
  });
});
