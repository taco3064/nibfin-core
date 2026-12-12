// The repositories the views answer, over a fake GitHub and the Worker's own objects of
// the installations.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import "./fake-cloudflare.test.ts";
import { harness } from "./fake-mcp.test.ts";
import { fakeDeps, fakeWorker, type Reply } from "./fake-worker.test.ts";
import { adminHeader, userHeader } from "./my-installations.ts";
import { hostsView, personView, repoView } from "./views.ts";

const { route } = await import("./routes.ts");
const { failure } = await import("./http.ts");
const { readConfig } = await import("./config.ts");
const { register } = await import("./registry.ts");
const { ObjectQuota } = await import("./mcp-ask.ts");

let logMock: ReturnType<typeof mock.method>;
beforeEach(() => {
  logMock = mock.method(console, "log", () => {});
});
afterEach(() => logMock.mock.restore());

const me = { id: 100, login: "ann" };
const other = { id: 101, login: "bo" };
const origin = "https://w.example";

const ok = (body: unknown): Reply => ({ status: 200, body });

const personal = (id: number) =>
  ({ id, account: { login: "ann", type: "User", id: me.id } });
const organization = (id: number, login = "acme") =>
  ({ id, account: { login, type: "Organization", id: 7 } });
const reachedBy = (...installations: object[]) => ok({ installations });
const membership = (role: string) => ok({ state: "active", role });

/** A repository as GitHub lists it for the user. */
const listed = (name: string, extra: object = {}) => ({
  id: name.length,
  full_name: name,
  html_url: `https://github.com/${name}`,
  private: true,
  permissions: { admin: false, push: true, pull: true },
  ...extra,
});

const repositories = (...items: object[]) =>
  ok({ total_count: items.length, repositories: items });
const listing = (id: number) => `GET /user/installations/${id}/repositories`;

type Answer = (request: Request) => Promise<Response>;

/** The Worker's own object of an installation with the `registrations`. */
async function installation(
  ...registrations: [string, { id: number; login: string }][]
): Promise<Answer> {
  const fake = fakeWorker();
  for (const [repo, user] of registrations) {
    await register(fake.state.storage, repo, user, 1);
  }
  return async (request) => {
    try {
      return await route(fake.service, request);
    } catch (error) {
      return failure(error);
    }
  };
}

const emptySearch = ok({
  data: {
    search: {
      issueCount: 0,
      pageInfo: { hasNextPage: false, endCursor: null },
      nodes: [],
    },
  },
});
const emptyRepo = ok({
  data: {
    repository: {
      nameWithOwner: "ann/app",
      viewerPermission: "ADMIN",
      issues: {
        totalCount: 0,
        pageInfo: { hasNextPage: false, endCursor: null },
        nodes: [],
      },
    },
  },
});

function context(
  routes: Record<string, Reply | Reply[]>,
  objects: Record<number, Answer>,
  used = 0,
) {
  const h = harness({}, objects);
  const deps = fakeDeps({
    "GET /user": ok(me),
    "POST /graphql": emptySearch,
    ...routes,
  });
  return {
    deps,
    env: h.env,
    app: readConfig(h.env),
    origin,
    count: { used },
    userId: me.id,
  };
}

const person = async (made: ReturnType<typeof context>) => {
  const { nibfinRepos, nibfinReposError } = await personView(made, "ghu_x");
  return { repos: nibfinRepos, code: nibfinReposError?.code };
};

const names = (repos: { repo: string }[] | null) => repos?.map(({ repo }) => repo);

const listings = (made: ReturnType<typeof context>) => made.deps.calls
  .filter((call) => call.url.endsWith("/repositories")).length;

describe("the repositories of the person view", () => {
  it("are those the user registered, as GitHub lists them", async () => {
    const made = context({
      "GET /user/installations": reachedBy(organization(2), personal(1)),
      "GET /user/memberships/orgs/acme": membership("member"),
      [listing(1)]: repositories(
        listed("ann/Zeta", {
          private: false, permissions: { admin: true, push: true, pull: true },
        }),
        listed("ann/unregistered"),
      ),
      [listing(2)]: repositories(
        listed("acme/App", {
          visibility: "internal",
          permissions: { maintain: true, push: true, pull: true },
        }),
        listed("acme/triage", { permissions: { triage: true, pull: true } }),
        listed("acme/read", { permissions: { pull: true } }),
        listed("acme/none", { private: undefined, permissions: {} }),
        listed("acme/theirs"),
      ),
    }, {
      1: await installation(["ann/zeta", me]),
      2: await installation(
        ["acme/app", me], ["acme/triage", me], ["acme/read", me],
        ["acme/none", me], ["acme/gone", me], ["acme/theirs", other]),
    });
    const { repos, code } = await person(made);
    assert.equal(code, undefined);
    const row = (repo: string, visibility: string, permission: string | null) =>
      ({ repo, url: `https://github.com/${repo}`, visibility, permission });
    assert.deepEqual(repos, [
      row("acme/App", "INTERNAL", "MAINTAIN"),
      row("acme/none", "PUBLIC", null),
      row("acme/read", "PRIVATE", "READ"),
      row("acme/triage", "PRIVATE", "TRIAGE"),
      row("ann/Zeta", "PUBLIC", "ADMIN"),
    ]);
    // One listing for each installation and none for each repository.
    assert.equal(listings(made), 2);
  });

  it("are all an organization's or a personal account's admin has", async () => {
    const made = context({
      "GET /user/installations": reachedBy(personal(1), organization(2)),
      "GET /user/memberships/orgs/acme": membership("admin"),
      [listing(1)]: repositories(listed("ann/theirs")),
      [listing(2)]: repositories(listed("acme/theirs", {
        permissions: { admin: true },
      }), listed("acme/app")),
    }, {
      1: await installation(["ann/theirs", other]),
      2: await installation(
        ["acme/theirs", other], ["acme/app", me], ["acme/app", other]),
    });
    const { repos } = await person(made);
    assert.deepEqual(names(repos), ["acme/app", "acme/theirs", "ann/theirs"]);
    assert.equal(made.deps.calls.filter(
      (call) => call.url.startsWith("/user/memberships/")).length, 1);
  });

  it("takes an account without an id for another's", async () => {
    const made = context({
      "GET /user/installations":
        reachedBy({ id: 1, account: { login: "ann", type: "User" } }),
    }, { 1: await installation(["ann/theirs", other]) });
    assert.deepEqual(await person(made), { repos: [], code: undefined });
    assert.equal(listings(made), 0);
  });

  it("are not shown when a read fails", async () => {
    const mine = await installation(["ann/app", me]);
    const org = { "GET /user/installations": reachedBy(organization(2)) };
    const one = { "GET /user/installations": reachedBy(personal(1)) };
    const many = {
      "GET /user/installations":
        reachedBy(...Array.from({ length: 31 }, (_, i) => personal(i + 1))),
    };
    const full = ok({
      total_count: 301,
      repositories: Array.from({ length: 100 }, (_, i) => listed(`ann/r${i}`)),
    });
    const cases: [Record<string, Reply>, Answer, string][] = [
      [{ ...one, [listing(1)]: { status: 500 } }, mine, "GITHUB_UNAVAILABLE"],
      [{ ...one, [listing(1)]: full }, mine, "SUBREQUESTS_LIMITED"],
      [{ "GET /user/installations": { status: 500 } }, mine, "GITHUB_UNAVAILABLE"],
      [{ ...org, "GET /user/memberships/orgs/acme": { status: 403 } }, mine,
        "ORG_MEMBERSHIP_UNREADABLE"],
      [one, () => Promise.resolve(failure(new Error("storage failed"))),
        "WORKER_FAILED"],
      [many, mine, "SUBREQUESTS_LIMITED"],
    ];
    for (const [routes, object, expected] of cases) {
      const made = context(routes, { 1: object, 2: object });
      assert.deepEqual(await person(made), { repos: null, code: expected });
    }
  });

  it("are not shown when no subrequest is left for an installation", async () => {
    const made = context(
      { "GET /user/installations": reachedBy(personal(1)) },
      { 1: await installation(["ann/app", me]) }, 47);
    assert.deepEqual(
      await person(made), { repos: null, code: "SUBREQUESTS_LIMITED" });
    assert.equal(made.count.used, 50);
  });

  it("tells a used up quota as the object told it", async () => {
    const quota = () => Promise.resolve(failure(new Error(
      "Exceeded allowed rows read in Durable Objects free tier.")));
    const made = context(
      { "GET /user/installations": reachedBy(personal(1)) }, { 1: quota });
    await assert.rejects(person(made), ObjectQuota);
  });
});

describe("the repositories of the other views", () => {
  it("are answered beside a repository's view", async () => {
    const made = context({
      "POST /graphql": emptyRepo,
      "GET /user/installations": reachedBy(personal(1)),
      [listing(1)]: repositories(listed("ann/app")),
    }, { 1: await installation(["ann/app", me]) });
    const made1 = await repoView(made, "ghu_x", "ann/app");
    assert.deepEqual(names(made1.nibfinRepos), ["ann/app"]);
    assert.equal(made.deps.calls.filter(
      (call) => call.url === "/user/installations").length, 1);
  });

  it("are the registrations of the stations view's installation", async () => {
    const made = context({
      "GET /user/installations": reachedBy(organization(2)),
      "GET /user/memberships/orgs/acme": membership("admin"),
    }, { 2: await installation(["acme/theirs", other]) });
    const report = await hostsView(made, "ghu_x", "acme");
    assert.deepEqual(report.repos, [{ repo: "acme/theirs", worker: origin }]);
    assert.equal(listings(made), 0);
  });

  it("leaves the stations view's list unread when the role is", async () => {
    const made = context({
      "GET /user/installations": reachedBy(organization(2)),
      "GET /user/memberships/orgs/acme": { status: 403 },
    }, { 2: () => Promise.resolve(failure(new Error("storage failed"))) });
    const report = await hostsView(made, "ghu_x", "acme");
    assert.equal(report.repos, null);
    assert.equal(report.reposError?.code, "ORG_MEMBERSHIP_UNREADABLE");
  });
});

describe("`GET /mine`", () => {
  it("answers an admin every repository and only their own hosts", async () => {
    const object = await installation(
      ["acme/b", other], ["Acme/A", me], ["acme/a", other]);
    const ask = async (headers: Record<string, string>) => {
      const url = `${origin}/installations/2/mine`;
      return (await object(new Request(url, { headers })))
        .json() as Promise<unknown>;
    };
    const mine = { [userHeader]: String(me.id) };
    assert.deepEqual(await ask(mine), { repos: ["Acme/A"], hosts: [] });
    const { repos } = await ask({ ...mine, [adminHeader]: "1" }) as
      { repos: string[] };
    assert.deepEqual(repos.map((repo) => repo.toLowerCase()), ["acme/a", "acme/b"]);
  });
});
