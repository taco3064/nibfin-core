// The pure rules of a station limited to repositories (`named-repos.ts`).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { appConfig, fakeDeps, type Reply } from "./fake-worker.test.ts";
import {
  holdsRepo,
  installedIds,
  requestedRepos,
  servesRepo,
} from "./named-repos.ts";

const list = [{ id: 1, repo: "Acme/App" }, { id: 2, repo: "acme/lib" }];

describe("holdsRepo", () => {
  it("lets the ids of the registrations decide", () => {
    assert.ok(holdsRepo(list, "acme/renamed", [1]));
    assert.ok(holdsRepo(list, "acme/renamed", [9, undefined, 2]));
    // Another repository that took a listed name over is not held.
    assert.ok(!holdsRepo(list, "acme/app", [9]));
  });

  it("takes the stored name, without case, when no registration has an id", () => {
    assert.ok(holdsRepo(list, "ACME/app", []));
    assert.ok(holdsRepo(list, "acme/app", [undefined]));
    assert.ok(!holdsRepo(list, "acme/other", []));
  });
});

describe("servesRepo", () => {
  it("needs the creator's registration with a listed id", () => {
    assert.ok(servesRepo(list, { repoId: 2 }));
    assert.ok(!servesRepo(list, { repoId: 3 }));
    assert.ok(!servesRepo(list, {}));
    assert.ok(!servesRepo(list, undefined));
  });
});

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
