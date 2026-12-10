// The due and diagnostics indexes follow registrations and the reads of settings: each
// reader's diagnostics, and no entry of a repository nobody registered.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import {
  addJob,
  call,
  checkIn,
  connect,
  fileReply,
  registerRepo,
  settingRoutes,
  webhook,
  type Worker,
} from "./drive-worker.test.ts";
import { appConfig, fakeWorker, ownerId, type Reply } from "./fake-worker.test.ts";
import { dueKey, limitKey } from "./keys.ts";
import { runRound } from "./offline-limit.ts";

let logMock: ReturnType<typeof mock.method>;
beforeEach(() => {
  logMock = mock.method(console, "log", () => {});
});
afterEach(() => logMock.mock.restore());

const broken = fileReply("{");
const team = (file: Reply = broken) => {
  const w = fakeWorker({ routes: settingRoutes("acme/app", file) });
  const real = w.deps.fetch;
  w.deps.fetch = (input, init) => {
    const auth = new Headers(init?.headers).get("authorization") ?? "";
    if (!(input as string).endsWith("/user")) {
      return real(input, init);
    }
    const id = auth.endsWith("bob") ? 2 : ownerId;
    return Promise.resolve(Response.json({ id, login: `u${id}` }));
  };
  return w;
};

const stored = (w: Worker, prefix: string) =>
  [...w.state.storage.data.keys()].filter((key) => key.startsWith(prefix)).sort();

const diagnosed = async (w: Worker, key: string) => {
  const { body } = await call(w, "/status", { token: key });
  return (body.diagnostics as Array<{ repo: string }>).map(({ repo }) => repo);
};

const push = (w: Worker) => webhook(w, "push", {
  repository: { full_name: "acme/app", default_branch: "main" },
  ref: "refs/heads/main",
});

describe("the diagnostics index", () => {
  it("follows each user's registration of a repository with a problem", async () => {
    const w = team();
    await registerRepo(w);
    const bob = await checkIn(w, "bobs", "ghu_bob");
    assert.deepEqual(await diagnosed(w, bob), []);
    await registerRepo(w, "acme/app", "ghu_bob");
    assert.deepEqual(stored(w, "diag"),
      ["diag:acme/app", `diagu:${ownerId}:acme/app`, "diagu:2:acme/app"].sort());
    assert.deepEqual(await diagnosed(w, bob), ["acme/app"]);
    await call(w, "/repos/acme/app", { method: "DELETE", token: "ghu_bob" });
    assert.deepEqual(await diagnosed(w, bob), []);
    await call(w, "/repos/acme/app", { method: "DELETE", token: "ghu_ann" });
    assert.deepEqual(stored(w, "diag"), []);
    assert.deepEqual(stored(w, "due:"), []);
    assert.deepEqual(stored(w, "limit:"), []);
  });

  it("is emptied by a read without a problem", async () => {
    const w = team();
    let fixed = false;
    const real = w.deps.fetch;
    const clean = (fileReply("{}") as { body: unknown }).body;
    w.deps.fetch = (input, init) =>
      fixed && (input as string).endsWith("/.nibfin/settings.json")
        ? Promise.resolve(Response.json(clean))
        : real(input, init);
    await registerRepo(w);
    assert.equal(stored(w, "diag").length, 2);
    fixed = true;
    await push(w);
    assert.deepEqual(stored(w, "diag"), []);
  });

  it("holds nothing of a repository nobody registered", async () => {
    const w = team();
    await registerRepo(w);
    const key = await checkIn(w);
    await connect(w, key);
    await addJob(w, key,
      { repo: "acme/app", issue: 1, stage: "shape", assignee: ownerId });
    await call(w, "/repos/acme/app", { method: "DELETE", token: "ghu_ann" });
    const job = [...w.state.storage.data.entries()]
      .find(([name]) => name.startsWith("job:"))!;
    // Its host stays away, so the job's repository is read although unregistered.
    await w.storage.put(job[0], { ...(job[1] as object), away: 1 });
    await connect(w, key);
    await w.state.idle();
    assert.deepEqual(stored(w, "diag"), []);
    assert.deepEqual(stored(w, "due:"), []);
  });
});

describe("the due index", () => {
  it("drops the entry of a repository nobody registered", async () => {
    const w = team();
    await w.storage.put(dueKey(0, "acme/gone"), "acme/gone");
    await w.storage.put(limitKey("acme/gone"), { dueAt: 0 });
    await runRound({
      storage: w.storage,
      config: appConfig,
      deps: w.deps,
      connected: () => Promise.resolve(new Set<string>()),
      jobs: () => Promise.resolve([]),
    });
    assert.deepEqual(stored(w, "due:"), []);
    assert.equal(w.deps.calls.length, 0);
  });
});

describe("diagnostics and reads of several repositories", () => {
  it("lists them in the order of the registrations' names", async () => {
    const repos = ["acme/app", "acme/app-two"];
    const w = fakeWorker({
      routes: {
        "GET /user": { status: 200, body: { id: ownerId, login: "ann" } },
        ...settingRoutes("acme/app", broken),
        ...settingRoutes("acme/app-two", broken),
      },
    });
    for (const repo of repos) {
      await registerRepo(w, repo);
    }
    const key = await checkIn(w);
    assert.deepEqual(await diagnosed(w, key), ["acme/app-two", "acme/app"]);
  });

  it("reads and withdraws what an earlier Worker left without a record", async () => {
    const repos = ["acme/app", "acme/lib"];
    const w = fakeWorker({
      routes: {
        "GET /user": { status: 200, body: { id: ownerId, login: "ann" } },
        ...settingRoutes("acme/app"),
        ...settingRoutes("acme/lib"),
      },
    });
    for (const repo of repos) {
      await registerRepo(w, repo);
    }
    const key = await checkIn(w);
    const socket = await connect(w, key, { claude: 2 });
    for (const repo of repos) {
      await addJob(w, key, { repo, issue: 1, stage: "shape", assignee: ownerId });
      await w.storage.delete(limitKey(repo));
    }
    socket.closed = { code: 1006 };
    await w.service.closed(socket);
    w.deps.clock.now += 2 * 60 * 1000;
    await webhook(w, "ping", {});
    assert.equal(stored(w, "limit:").length, 2);
    await w.storage.delete(limitKey("acme/app"));
    await webhook(w, "installation_repositories", {
      action: "removed",
      repositories_removed: [{ full_name: "acme/app" }],
    });
    assert.deepEqual(stored(w, "repo:"), [`repo:acme/lib:${ownerId}`]);
  });
});
