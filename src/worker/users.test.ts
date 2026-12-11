// Several users in one installation: each registers repositories, owns their hosts and
// gets their own Issues' jobs, tokens and records, and the admin sees everything.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import {
  addJob,
  call,
  checkIn,
  connect,
  done,
  jobIds,
  registerRepo,
  webhook,
  type Worker,
} from "./drive-worker.test.ts";
import { fakeWorker, ownerId, type Reply } from "./fake-worker.test.ts";

let logs: string[] = [];
let logMock: ReturnType<typeof mock.method>;

beforeEach(() => {
  logs = [];
  logMock = mock.method(console, "log", (line: string) => {
    logs.push(line);
  });
});

afterEach(() => {
  logMock.mock.restore();
});

const bobId = 7;
const people: Record<string, { id: number; login: string }> = {
  ghu_ann: { id: ownerId, login: "ann" },
  ghu_bob: { id: bobId, login: "bob" },
};

const repositories = ["acme/app", "acme/lib"].map((fullName, index) =>
  ({ id: index + 1, name: fullName.split("/")[1], full_name: fullName }));

const tokenRoutes: Record<string, Reply> = {
  "POST /app/installations/42/access_tokens": {
    status: 201,
    body: { token: "ghs_x", expires_at: "2026-11-30T10:00:00Z" },
  },
  "GET /installation/repositories": {
    status: 200,
    body: { total_count: 2, repositories },
  },
  "GET /users/nibfin-acme%5Bbot%5D": {
    status: 200,
    body: { login: "nibfin-acme[bot]", id: 7 },
  },
  "GET /repos/acme/app/contents/.nibfin/settings.json": { status: 404 },
  "GET /repos/acme/lib/contents/.nibfin/settings.json": { status: 404 },
};

/** A Worker whose `GET /user` answers by the token, as GitHub does. */
function installation(organization = false, routes: Record<string, Reply> = {}) {
  const w = fakeWorker({ routes: { ...tokenRoutes, ...routes }, organization });
  const real = w.deps.fetch;
  w.deps.fetch = async (input, init) => {
    const url = new URL(input as string);
    const auth = new Headers(init?.headers).get("authorization") ?? "";
    const person = people[auth.slice("Bearer ".length)];
    if (url.pathname === "/user" && person !== undefined) {
      return Response.json(person);
    }
    return real(input, init);
  };
  return w;
}

/** `ann` uses `app` and `lib`, `bob` only `app`; each has a host. */
async function team(w: Worker = installation()) {
  for (const [repo, token] of [
    ["acme/app", "ghu_ann"],
    ["acme/lib", "ghu_ann"],
    ["acme/app", "ghu_bob"],
  ]) {
    assert.equal((await registerRepo(w, repo, token)).status, 200);
  }
  const ann = await checkIn(w, "anns", "ghu_ann");
  const bob = await checkIn(w, "bobs", "ghu_bob");
  return { w, ann, bob };
}

const shape = (issue: number, assignee: number | null, repo = "acme/app") =>
  ({ repo, issue, stage: "shape", assignee });

const status = async (w: Worker, key: string) =>
  (await call(w, "/status", { token: key })).body as {
    hosts: Array<{ name: string }>;
    jobs: Array<{ repo: string; issue?: number; waiting?: string }>;
    records: Array<Record<string, unknown>>;
    queued: number;
    running: number;
  };

const token = (w: Worker, key: string, id: string) =>
  call(w, `/jobs/${id}/token`, { method: "POST", token: key });

/** The repositories the last token was minted for. */
const minted = (w: Worker) =>
  w.deps.calls
    .filter((item) => item.url.endsWith("/access_tokens"))
    .map((item) => item.body as { repositories?: string[] } | undefined)
    .filter((body) => body?.repositories !== undefined)
    .at(-1)?.repositories;

describe("an owner and a collaborator in one installation", () => {
  it("give each their own Issues, tokens and records", async () => {
    const { w, ann, bob } = await team();
    const annSocket = await connect(w, ann, { claude: 2 });
    const bobSocket = await connect(w, bob, { claude: 2 });
    const mine = await addJob(w, ann, shape(1, ownerId));
    const theirs = await addJob(w, ann, shape(2, bobId));
    assert.deepEqual(jobIds(annSocket), [mine.body.id]);
    assert.deepEqual(jobIds(bobSocket), [theirs.body.id]);
    assert.equal((await token(w, ann, mine.body.id as string)).status, 200);
    assert.deepEqual(minted(w), ["app", "lib"]);
    assert.equal((await token(w, bob, theirs.body.id as string)).status, 200);
    assert.deepEqual(minted(w), ["app"]);

    await done(w, ann, mine.body.id as string);
    await done(w, bob, theirs.body.id as string);
    const seen = async (key: string) =>
      (await status(w, key)).records.map((record) => record.issue).sort();
    // `ann` is the account, so the admin of this installation.
    assert.deepEqual(await seen(ann), [1, 2]);
    assert.deepEqual(await seen(bob), [2]);
    for (const record of (await status(w, ann)).records) {
      assert.equal(record.user, undefined);
    }
  });

  it("ignore an Assignee who did not register the repository", async () => {
    const { w, ann } = await team();
    const payload = {
      action: "labeled",
      sender: { login: "ann" },
      repository: { full_name: "acme/lib", owner: { id: ownerId } },
      issue: { number: 1, labels: [{ name: "scope" }], assignees: [{ id: bobId }] },
      label: { name: "scope" },
    };
    const answer = await webhook(w, "issues", payload);
    assert.equal(answer.body.code, "ASSIGNEE_NOT_SERVED");
    const woken = await addJob(w, ann, shape(2, bobId, "acme/lib"));
    assert.equal(woken.body.code, "ASSIGNEE_NOT_SERVED");
    assert.equal((await status(w, ann)).jobs.length, 0);
  });

  it("run a job without an Assignee only for a user of its repository", async () => {
    const { w, ann, bob } = await team();
    const bobSocket = await connect(w, bob);
    const push = await webhook(w, "push", {
      ref: "refs/heads/topic",
      after: "a".repeat(40),
      repository: { full_name: "acme/lib", default_branch: "main" },
      sender: { login: "ann" },
    });
    assert.equal(push.status, 200);
    const route = { ...shape(3, null, "acme/lib"), stage: "route" };
    const woken = await addJob(w, ann, route);
    assert.deepEqual(jobIds(bobSocket), []);
    assert.equal((await status(w, ann)).jobs.at(-1)?.waiting, "NO_HOST");
    const annSocket = await connect(w, ann);
    assert.ok(jobIds(annSocket).includes(woken.body.id));
  });

  it("send a verification stage to a user of its repository or a code host", async () => {
    const { w, ann, bob } = await team();
    const bobSocket = await connect(w, bob, {}, { verification: 4 });
    const verify = {
      repo: "acme/lib",
      stage: "verify",
      verifyStage: { stage: "test", target: "b".repeat(40) },
    };
    const queued = await addJob(w, ann, verify);
    assert.deepEqual(jobIds(bobSocket), []);
    const code = await call(w, "/hosts/codes", { method: "POST", token: "ghu_ann" });
    const hosted = await call(w, "/hosts", {
      method: "POST",
      json: { name: "hosted", code: code.body.code },
    });
    const socket = await connect(w, hosted.body.key as string, {}, { verification: 1 });
    assert.deepEqual(jobIds(socket), [queued.body.id]);
    assert.deepEqual(jobIds(bobSocket), []);
  });

  it("see only their own hosts, jobs and diagnostics unless admin", async () => {
    const { w, ann, bob } = await team();
    await w.storage.put("limit:acme/lib", {
      readAt: w.deps.clock.now,
      attemptedAt: w.deps.clock.now,
      setting: { problem: "CONFIG_NOT_JSON" },
    });
    await addJob(w, ann, shape(1, ownerId, "acme/lib"));
    await addJob(w, ann, shape(2, bobId));
    const all = await status(w, ann);
    assert.deepEqual(all.hosts.map(({ name }) => name).sort(), ["anns", "bobs"]);
    assert.deepEqual([all.jobs.length, all.queued], [2, 2]);
    const own = await status(w, bob);
    assert.deepEqual(own.hosts.map(({ name }) => name), ["bobs"]);
    assert.deepEqual(own.jobs.map(({ repo }) => repo), ["acme/app"]);
    assert.deepEqual([own.queued, own.running], [1, 0]);
    assert.deepEqual((own as unknown as { diagnostics: unknown[] }).diagnostics, []);
  });

  it("let the admin revoke any host and others only their own", async () => {
    const { w, bob } = await team();
    const list = async (who: string) =>
      ((await call(w, "/hosts", { token: who })).body.hosts as Array<
        { name: string }
      >).map(({ name }) => name).sort();
    assert.deepEqual(await list("ghu_ann"), ["anns", "bobs"]);
    assert.deepEqual(await list("ghu_bob"), ["bobs"]);
    const refused = await call(w, `/hosts/${ownerId}/anns`,
      { method: "DELETE", token: "ghu_bob" });
    assert.deepEqual([refused.status, refused.body.code], [403, "NOT_ADMIN"]);
    const own = await call(w, `/hosts/${bobId}/bobs`,
      { method: "DELETE", token: "ghu_bob" });
    assert.equal(own.status, 200);
    assert.equal((await call(w, "/status", { token: bob })).status, 401);
    await checkIn(w, "bobs", "ghu_bob");
    const revoked = await call(w, `/hosts/${bobId}/bobs`,
      { method: "DELETE", token: "ghu_ann" });
    assert.equal(revoked.status, 200);
    assert.deepEqual(await list("ghu_ann"), ["anns"]);
  });

  it("remove only their own registration", async () => {
    const { w } = await team();
    const repos = async (who: string) =>
      ((await call(w, "/repos", { token: who })).body.repos as Array<
        { repo: string; by: string }
      >).map(({ repo, by }) => `${repo} ${by}`);
    assert.deepEqual(await repos("ghu_bob"), ["acme/app bob"]);
    await call(w, "/repos/acme/app", { method: "DELETE", token: "ghu_bob" });
    assert.deepEqual(await repos("ghu_bob"), []);
    assert.deepEqual(await repos("ghu_ann"), ["acme/app ann", "acme/lib ann"]);
    assert.ok(w.state.storage.data.has("repo:acme/app:100"));
  });
});

describe("an organization installation with two members", () => {
  const membership = (id: number, role: string): Reply =>
    ({ status: 200, body: { state: "active", role, user: { id } } });
  const routes = {
    "GET /orgs/acme/memberships/ann": membership(ownerId, "admin"),
    "GET /orgs/acme/memberships/bob": membership(bobId, "member"),
  };

  it("show the admin everything and a member their own", async () => {
    const { w, ann, bob } = await team(installation(true, routes));
    await addJob(w, ann, shape(1, ownerId, "acme/lib"));
    assert.equal((await status(w, ann)).jobs.length, 1);
    assert.equal((await status(w, bob)).jobs.length, 0);
    const mint = w.deps.calls.find((item) =>
      JSON.stringify(item.body) === '{"permissions":{"members":"read"}}');
    assert.ok(mint);
  });

  it("show the member view when the membership cannot be read", async () => {
    const answers: Record<string, Reply>[] = [
      { "GET /orgs/acme/memberships/ann": { status: 403 } },
      { "GET /orgs/acme/memberships/ann": { status: 404 } },
      // The login now belongs to another user.
      { "GET /orgs/acme/memberships/ann": membership(999, "admin") },
    ];
    for (const [index, reply] of answers.entries()) {
      logs = [];
      const { w, ann } = await team(installation(true, reply));
      assert.deepEqual((await status(w, ann)).hosts.map(({ name }) => name), ["anns"]);
      const logged = logs.some((line) => line.includes("ADMIN_UNREADABLE"));
      assert.equal(logged, index === 0);
    }
  });

  it("take the admin's role from the user's own membership", async () => {
    const mine: Reply = { status: 200, body: { state: "active", role: "admin" } };
    const w = installation(true, { "GET /user/memberships/orgs/acme": mine });
    const code = await call(w, "/hosts/codes", { method: "POST", token: "ghu_bob" });
    assert.equal(code.status, 201);
  });
});

/** The whole `/status` answer to a host key or a user token. */
const view = async (w: Worker, credential: string) => {
  const answer = await call(w, "/status", { token: credential });
  assert.equal(answer.status, 200);
  return answer.body;
};

/** A job of each user, one done and one waiting, and a mistake in `lib`'s settings. */
async function busy(organization = false, routes: Record<string, Reply> = {}) {
  const made = await team(installation(organization, routes));
  const { w, ann, bob } = made;
  await w.storage.put("limit:acme/lib", {
    readAt: w.deps.clock.now,
    attemptedAt: w.deps.clock.now,
    setting: { problem: "CONFIG_NOT_JSON" },
  });
  const diagnosis = { repo: "acme/lib", code: "CONFIG_NOT_JSON" };
  await w.storage.put("diag:acme/lib", diagnosis);
  await w.storage.put(`diagu:${ownerId}:acme/lib`, diagnosis);
  await connect(w, ann, { claude: 1 });
  await connect(w, bob, { claude: 1 });
  const mine = await addJob(w, ann, shape(1, ownerId, "acme/lib"));
  const theirs = await addJob(w, ann, shape(2, bobId));
  await done(w, ann, mine.body.id as string);
  await done(w, bob, theirs.body.id as string);
  await addJob(w, ann, shape(3, ownerId, "acme/lib"));
  await addJob(w, ann, shape(4, bobId));
  return made;
}

describe("GET /status with a user token", () => {
  const issues = (body: Record<string, unknown>, field: "jobs" | "records") =>
    (body[field] as Array<{ issue: number }>).map(({ issue }) => issue).sort();
  const hostNames = (body: Record<string, unknown>) =>
    (body.hosts as Array<{ name: string }>).map(({ name }) => name).sort();
  const diagnosed = (body: Record<string, unknown>) =>
    (body.diagnostics as Array<{ repo: string }>).map(({ repo }) => repo);

  const checkViews = async ({ w, ann, bob }: Awaited<ReturnType<typeof busy>>) => {
    const all = await view(w, "ghu_ann");
    assert.deepEqual(all, await view(w, ann));
    assert.deepEqual(hostNames(all), ["anns", "bobs"]);
    assert.deepEqual(issues(all, "jobs"), [3, 4]);
    assert.deepEqual(issues(all, "records"), [1, 2]);
    assert.deepEqual(diagnosed(all), ["acme/lib"]);
    const own = await view(w, "ghu_bob");
    assert.deepEqual(own, await view(w, bob));
    assert.deepEqual(hostNames(own), ["bobs"]);
    assert.deepEqual(issues(own, "jobs"), [4]);
    assert.deepEqual(issues(own, "records"), [2]);
    assert.deepEqual(diagnosed(own), []);
  };

  it("shows the account everything and a collaborator their own", async () => {
    await checkViews(await busy());
  });

  const membership = (role: string, id: number): Reply =>
    ({ status: 200, body: { state: "active", role, user: { id } } });
  const asApp = {
    "GET /orgs/acme/memberships/ann": membership("admin", ownerId),
    "GET /orgs/acme/memberships/bob": membership("member", bobId),
  };
  /** The membership `GET /user/memberships/orgs/acme` answers to each user's token. */
  const own = (w: Worker, reply: (token: string) => Response) => {
    const real = w.deps.fetch;
    w.deps.fetch = async (input, init) => {
      if (new URL(input as string).pathname !== "/user/memberships/orgs/acme") {
        return real(input, init);
      }
      return reply(new Headers(init?.headers).get("authorization")!);
    };
  };

  it("shows an organization's admin everything and a member their own", async () => {
    const made = await busy(true, asApp);
    own(made.w, (auth) => Response.json(
      { state: "active", role: auth.endsWith("ghu_ann") ? "admin" : "member" }));
    await checkViews(made);
  });

  it("refuses when the membership cannot be read", async () => {
    for (const [failed, code, name] of [
      [403, 403, "ORG_MEMBERSHIP_UNREADABLE"],
      [500, 502, "GITHUB_UNAVAILABLE"],
    ] as const) {
      const { w } = await team(installation(true, asApp));
      own(w, () => new Response(null, { status: failed }));
      const answer = await call(w, "/status", { token: "ghu_ann" });
      assert.deepEqual([answer.status, answer.body.code], [code, name]);
    }
  });

  it("answers empty lists to a user with nothing registered", async () => {
    const w = installation();
    const body = await view(w, "ghu_bob");
    assert.deepEqual(
      [body.hosts, body.jobs, body.records, body.diagnostics], [[], [], [], []]);
  });

  it("refuses a token that does not reach, before reading storage", async () => {
    const reach = "GET /user/installations";
    const none = { status: 200, body: { total_count: 0, installations: [] } };
    const cases: Array<[Record<string, Reply>, number, string]> = [
      [{ [reach]: none }, 403, "NOT_IN_INSTALLATION"],
      [{ "GET /app/installations/42": { status: 404 } }, 404, "INSTALLATION_UNKNOWN"],
      [{ "GET /user": { status: 401 } }, 401, "USER_TOKEN_INVALID"],
    ];
    for (const [routes, code, name] of cases) {
      const user = { status: 200, body: { id: bobId, login: "bob" } };
      const w = fakeWorker({ routes: { "GET /user": user, ...routes } });
      const answer = await call(w, "/status", { token: "ghu_x" });
      assert.deepEqual([answer.status, answer.body.code], [code, name]);
      assert.equal(w.state.storage.rows.read, 0);
    }
  });

  it("takes any other bearer for a host key", async () => {
    const w = installation();
    for (const token of ["gho_x", "nibfin_x"]) {
      const answer = await call(w, "/status", { token });
      assert.deepEqual([answer.status, answer.body.code], [401, "HOST_KEY_INVALID"]);
    }
  });
});

describe("PUT /repos", () => {
  const repoRead = "GET /repos/acme/app";
  const answered = (permissions: unknown, full_name = "acme/app"): Reply =>
    ({ status: 200, body: { full_name, permissions } });

  async function put(routes: Record<string, Reply>) {
    const w = installation(false, routes);
    const answer = await call(w, "/repos/acme/app",
      { method: "PUT", token: "ghu_bob" });
    const stored = [...w.state.storage.data.keys()].filter((key) =>
      key.startsWith("repo:") || key.startsWith("reg:"));
    return { w, answer, stored };
  }

  it("registers a writer under both keys, without listing repositories", async () => {
    for (const permissions of [{ push: true }, { maintain: true }, { admin: true }]) {
      const { w, answer, stored } = await put({ [repoRead]: answered(permissions) });
      assert.equal(answer.status, 200);
      assert.deepEqual(stored.sort(), ["reg:7:acme/app", "repo:acme/app:7"]);
      assert.ok(w.deps.calls.every(({ url }) => !url.endsWith("/repositories")));
    }
  });

  it("refuses without writing anything", async () => {
    const cases: Array<[Reply, number, string]> = [
      [answered({ pull: true }), 403, "REPO_WRITE_REQUIRED"],
      [{ status: 404 }, 403, "REPO_WRITE_REQUIRED"],
      [{ status: 403 }, 502, "GITHUB_UNAVAILABLE"],
      [{ status: 500 }, 502, "GITHUB_UNAVAILABLE"],
      [{ status: 401 }, 401, "USER_TOKEN_INVALID"],
      [{ status: 200, body: { full_name: "acme/app" } }, 502, "GITHUB_UNAVAILABLE"],
      [answered({ push: true }, "acme/new"), 409, "REPO_RENAMED"],
    ];
    for (const [reply, code, name] of cases) {
      const { w, answer, stored } = await put({ [repoRead]: reply });
      assert.deepEqual([answer.status, answer.body.code], [code, name]);
      assert.deepEqual(stored, []);
      assert.ok(w.deps.calls.every(({ url }) => url !== "/repos/acme/app/installation"));
    }
  });

  it("refuses a repository this installation does not cover", async () => {
    const check = "GET /repos/acme/app/installation";
    for (const reply of [{ status: 404 }, { status: 200, body: { id: 43 } }]) {
      const { answer, stored } = await put({ [check]: reply });
      assert.equal(answer.body.code, "REPO_NOT_IN_INSTALLATION");
      assert.deepEqual(stored, []);
    }
    const failed = await put({ [check]: { status: 500 } });
    assert.equal(failed.answer.body.code, "GITHUB_UNAVAILABLE");
  });
});
