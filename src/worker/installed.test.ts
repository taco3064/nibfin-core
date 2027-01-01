// `GET /installed`: what an installation looks like to the user who asks.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import "./fake-cloudflare.test.ts";
import { appConfig, fakeDeps, type Reply, request } from "./fake-worker.test.ts";
import { installed } from "./installed.ts";

const { default: entry } = await import("./index.ts");

let logMock: ReturnType<typeof mock.method>;

beforeEach(() => {
  logMock = mock.method(console, "log", () => undefined);
});

afterEach(() => {
  logMock.mock.restore();
});

const settingsPage = "https://github.com/settings/installations/42";
const installation = {
  id: 42,
  account: { login: "Acme", type: "User" },
  permissions: { contents: "write", issues: "read" },
  events: ["issues"],
  html_url: settingsPage,
  repository_selection: "selected",
};
const app = {
  permissions: { contents: "write", issues: "read" },
  events: ["issues"],
};
const listing = "GET /user/installations/42/repositories";
const repositories = (total: number, ...names: string[]): Reply => ({
  status: 200,
  body: { total_count: total, repositories: names.map((full_name) => ({ full_name })) },
});

function github(routes: Record<string, Reply> = {}) {
  return fakeDeps({
    "GET /user/installations": {
      status: 200,
      body: { installations: [installation] },
    },
    "GET /app": { status: 200, body: app },
    [listing]: repositories(2, "Acme/App", "acme/lib"),
    ...routes,
  });
}

const ask = (deps: ReturnType<typeof github>, query: string, token = "ghu_t") =>
  installed(deps, appConfig, request(`/installed${query}`, { token }));

const answer = async (deps: ReturnType<typeof github>, query: string) =>
  (await ask(deps, query)).json() as Promise<Record<string, unknown>>;

describe("GET /installed", () => {
  it("names the covered repositories the caller can access", async () => {
    const deps = github();
    const found = await answer(deps, "?repo=acme/app&repo=acme/secret");
    assert.deepEqual(found, {
      account: "Acme",
      installed: true,
      installation: {
        id: 42,
        account: { login: "Acme", type: "User" },
        repository_selection: "selected",
      },
      repos: ["acme/app"],
      complete: true,
      pending: { permissions: {}, events: [] },
    });
    const [list, registration, repos] = deps.calls;
    assert.equal(list.auth, "Bearer ghu_t");
    assert.match(registration.auth ?? "", /^Bearer ey/);
    assert.equal(repos.auth, "Bearer ghu_t");
  });

  it("reads no repository when none is asked", async () => {
    const deps = github();
    const found = await answer(deps, "?account=ACME");
    assert.deepEqual([found.repos, found.complete], [[], true]);
    assert.equal(deps.calls.length, 2);
  });

  it("answers not installed for an account the token does not reach", async () => {
    const deps = github();
    assert.deepEqual(await answer(deps, "?account=other"), {
      account: "other",
      installed: false,
    });
    assert.equal(deps.calls.length, 1);
  });

  it("names what the installation has yet to accept, and where", async () => {
    const wanted = {
      permissions: {
        contents: "write",
        issues: "write",
        members: "read",
        odd: "unheard-of",
      },
      events: ["issues", "push"],
    };
    const deps = github({ "GET /app": { status: 200, body: wanted } });
    const found = await answer(deps, "?account=acme");
    assert.deepEqual(found.pending, {
      permissions: { issues: "write" },
      events: ["push"],
    });
    assert.equal(found.accept_url, settingsPage);
  });

  it("asks only an organization to accept an organization permission", async () => {
    const wanted = { ...app, permissions: { ...app.permissions, members: "read" } };
    for (const [type, permissions, page] of [
      ["User", {}, undefined],
      ["Organization", { members: "read" }, settingsPage],
    ] as const) {
      const account = { login: "Acme", type };
      const deps = github({
        "GET /user/installations": {
          status: 200,
          body: { installations: [{ ...installation, account }] },
        },
        "GET /app": { status: 200, body: wanted },
      });
      const found = await answer(deps, "?account=acme");
      assert.deepEqual(found.pending, { permissions, events: [] }, type);
      assert.equal(found.accept_url, page, type);
    }
  });

  it("takes an installation answered without its permissions", async () => {
    const bare = { id: 42, account: { login: "acme", type: "User" } };
    const deps = github({
      "GET /user/installations": { status: 200, body: { installations: [bare] } },
    });
    const found = await answer(deps, "?account=acme");
    assert.deepEqual(found.pending, app);
  });

  it("says when the pages did not hold every repository", async () => {
    const page = Array.from({ length: 100 }, (_, index) => `acme/r${index}`);
    const deps = github({ [listing]: repositories(500, ...page) });
    const found = await answer(deps, "?repo=acme/app");
    assert.deepEqual([found.repos, found.complete], [[], false]);
    assert.equal(deps.calls.filter((call) => call.url.endsWith("sitories")).length, 3);
  });

  it("refuses another query", async () => {
    const many = Array.from({ length: 31 }, (_, index) => `repo=a/r${index}`);
    for (const query of [
      "",
      "?x=1",
      "?account=a&account=b",
      "?account=a/b",
      "?account=",
      "?repo=acme",
      "?repo=a/b/c",
      "?repo=a/..",
      "?repo=a/x&repo=b/x",
      `?${many.join("&")}`,
    ]) {
      const deps = github();
      await assert.rejects(ask(deps, query), { code: "QUERY_INVALID" }, query);
      assert.equal(deps.calls.length, 0);
    }
  });

  it("takes only a user token", async () => {
    await assert.rejects(ask(github(), "?account=a", "ghp_x"), {
      code: "USER_TOKEN_REQUIRED",
    });
  });

  it("fails as GitHub does", async () => {
    const query = "?repo=acme/app";
    for (const [route, reply, code] of [
      ["GET /user/installations", { status: 401 }, "USER_TOKEN_INVALID"],
      ["GET /app", { status: 401 }, "APP_AUTH_REJECTED"],
      ["GET /app", { status: 200, body: {} }, "GITHUB_UNAVAILABLE"],
      [listing, { status: 500 }, "GITHUB_UNAVAILABLE"],
      [listing, { status: 200, body: {} }, "GITHUB_UNAVAILABLE"],
    ] as const) {
      await assert.rejects(ask(github({ [route]: reply }), query), { code });
    }
  });

  it("is answered at the root by the entry, and only by GET", async () => {
    const env = {
      NIBFIN_APP_CLIENT_ID: "Iv1.client",
      NIBFIN_APP_PRIVATE_KEY: appConfig.privateKey,
      NIBFIN_WEBHOOK_SECRET: "SECRET",
      QUEUE: {
        idFromName: () => assert.fail("no object is asked"),
        get: () => assert.fail("no object is asked"),
      },
    };
    const get = await entry.fetch(request("/installed?account=a"), env);
    assert.equal(get.status, 401);
    const post = await entry.fetch(request("/installed", { method: "POST" }), env);
    assert.equal(post.status, 404);
  });
});
