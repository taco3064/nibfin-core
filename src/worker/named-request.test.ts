// Reading the repositories a request for a code names (`named-request.ts`).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { appConfig, fakeDeps, type Reply } from "./fake-worker.test.ts";
import { installedIds, requestedRepos } from "./named-request.ts";

describe("requestedRepos", () => {
  it("answers each name once, or nothing without a list", () => {
    assert.equal(requestedRepos(undefined), undefined);
    assert.deepEqual(requestedRepos(["acme/app", "Acme/App", "acme/lib"]),
      ["Acme/App", "acme/lib"]);
  });

  it("refuses anything but a non-empty list of names", () => {
    for (const value of [
      null, "acme/app", [], {}, [1], ["acme"], ["a/b/c"], ["acme/.."], ["acme/a b"],
    ]) {
      assert.throws(() => requestedRepos(value), { status: 400, code: "REPO_INVALID" },
        JSON.stringify(value));
    }
  });
});

describe("installedIds", () => {
  const routes = (id: unknown): Record<string, Reply> => ({
    "POST /app/installations/42/access_tokens": {
      status: 201,
      body: { token: "ghs_x", expires_at: "2026-11-30T10:00:00Z" },
    },
    "GET /installation/repositories": {
      status: 200,
      body: {
        total_count: 1,
        repositories: [{ id, name: "app", full_name: "Acme/App" }],
      },
    },
  });
  const read = (id: unknown, name = "acme/app") => {
    const deps = fakeDeps(routes(id));
    return { deps, ids: installedIds(deps, appConfig, 42, [name]) };
  };

  it("reads the ids with a token that may only read metadata", async () => {
    const { deps, ids } = read(5);
    assert.deepEqual(await ids, [{ id: 5, repo: "Acme/App" }]);
    assert.deepEqual(deps.calls[0].body, { permissions: { metadata: "read" } });
  });

  it("refuses a name the installation does not list, and no id", async () => {
    await assert.rejects(read(5, "acme/old").ids,
      { status: 409, code: "REPO_NOT_IN_INSTALLATION" });
    await assert.rejects(read("5").ids, { status: 502, code: "GITHUB_UNAVAILABLE" });
  });
});
