// An installation's life: its removal empties its object, a suspension stops dispatch
// and a repository that leaves it is withdrawn.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import {
  addJob,
  call,
  checkIn,
  connect,
  issuePayload,
  jobIds,
  knownLimit,
  registerRepo,
  settingRoutes,
  userToken,
  webhook,
  type Worker,
} from "./drive-worker.test.ts";
import { fakeWorker, ownerId, type Reply } from "./fake-worker.test.ts";
import { installationState } from "./removal.ts";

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
const account = { id: ownerId, login: "acme", type: "User" };
/** What GitHub says of the installation: suspended or not. */
const installation = (suspended: boolean): Reply => ({
  status: 200,
  body: { account, suspended_at: suspended ? "2026-12-10T00:00:00Z" : null },
});
const path = "GET /app/installations/42";

function worker(routes: Record<string, Reply | Reply[]> = {}) {
  return fakeWorker({
    routes: {
      "GET /user": { status: 200, body: { id: ownerId, login: "ann" } },
      ...settingRoutes(),
      ...routes,
    },
  });
}

const agent = (issue: number, repo = "acme/app", assignee = ownerId) =>
  ({ repo, issue, stage: "shape", assignee });

const keysOf = (w: Worker) => [...w.state.storage.data.keys()].sort();

const status = async (w: Worker, key: string) =>
  (await call(w, "/status", { token: key })).body.jobs as Array<
    Record<string, unknown>
  >;

describe("installation.deleted", () => {
  it("leaves no row, closes every host and is safe to redeliver", async () => {
    const w = worker();
    await registerRepo(w);
    const key = await checkIn(w);
    await call(w, "/hosts/codes", { method: "POST", token: userToken });
    const socket = await connect(w, key);
    await addJob(w, key, agent(1));
    await addJob(w, key, agent(2));
    const other = worker();
    await registerRepo(other);
    const kept = keysOf(other);

    const answer = await webhook(w, "installation", { action: "deleted" });
    assert.deepEqual(answer.body, { state: "removed" });
    assert.deepEqual(keysOf(w), []);
    assert.deepEqual(socket.closed, { code: 4001, reason: "HOST_KEY_INVALID" });
    assert.ok(logs.some((line) => line.includes("INSTALLATION_REMOVED")));
    const refused = await call(w, "/status", { token: key });
    assert.equal(refused.body.code, "HOST_KEY_INVALID");
    assert.deepEqual((await call(w, "/repos", { token: userToken })).body, {
      repos: [],
    });
    assert.deepEqual(await (await w.service.mine(ownerId)).json(), {
      repos: [],
      hosts: [],
    });
    const again = await webhook(w, "installation", { action: "deleted" });
    assert.deepEqual(again.body, { state: "removed" });
    assert.deepEqual(keysOf(w), []);
    assert.deepEqual(keysOf(other), kept);
  });

  it("lets no request in flight write a row back", async () => {
    const w = worker();
    const real = w.deps.fetch;
    const gate = Promise.withResolvers<void>();
    const reached = Promise.withResolvers<void>();
    w.deps.fetch = async (input, init) => {
      if ((input as string).endsWith("/repos/acme/app/installation")) {
        reached.resolve();
        await gate.promise;
      }
      return real(input, init);
    };
    const pending = call(w, "/repos/acme/app", { method: "PUT", token: userToken });
    await reached.promise;
    await webhook(w, "installation", { action: "deleted" });
    gate.resolve();
    const answer = await pending;
    assert.deepEqual([answer.status, answer.body.code], [404, "INSTALLATION_UNKNOWN"]);
    assert.deepEqual(keysOf(w), []);
  });

  it("ignores the installation's other actions", async () => {
    const w = worker();
    for (const payload of [{ action: "created" }, null]) {
      const answer = await webhook(w, "installation", payload);
      assert.deepEqual(answer.body, { state: "ignored", code: "EVENT_IGNORED" });
    }
  });
});

describe("the object's state", () => {
  it("empties the storage and then writes no more", async () => {
    const w = worker();
    const state = installationState(w.state);
    const pair = { request: "a", response: "a" };
    state.setWebSocketAutoResponse(pair);
    assert.equal(w.state.autoResponse, pair);
    await state.storage.put("job:a", 1);
    await state.storage.deleteAll();
    assert.deepEqual(keysOf(w), []);
    await state.storage.put("job:a", 1);
    await state.remove();
    await assert.rejects(state.storage.put("job:a", 1), {
      code: "INSTALLATION_UNKNOWN",
    });
    assert.deepEqual(keysOf(w), []);
  });
});

describe("a suspended installation", () => {
  async function ready(...replies: Reply[]) {
    const w = worker({ [path]: replies });
    await registerRepo(w);
    // The check-in reads the installation once before the deliveries do.
    const key = await checkIn(w);
    const socket = await connect(w, key);
    return { w, key, socket };
  }

  const send = (w: Worker, action: string) => webhook(w, "installation", { action });

  it("starts nothing until it is unsuspended", async () => {
    const { w, key, socket } = await ready(
      installation(false), installation(true), installation(true),
      installation(true), installation(false));
    assert.deepEqual((await send(w, "suspend")).body, { state: "suspended" });
    const queued = await addJob(w, key, agent(1));
    assert.deepEqual(jobIds(socket), []);
    // `/status` reads the installation for the admin role.
    assert.equal((await status(w, key))[0].waiting, "INSTALLATION_SUSPENDED");
    // Out of order: GitHub still says suspended.
    assert.deepEqual((await send(w, "unsuspend")).body, { state: "suspended" });
    assert.deepEqual(jobIds(socket), []);
    assert.deepEqual((await send(w, "unsuspend")).body, { state: "resumed" });
    assert.deepEqual(jobIds(socket), [queued.body.id]);
  });

  it("follows the delivery when GitHub cannot be read", async () => {
    const w = worker({ [path]: { status: 500 } });
    assert.deepEqual((await send(w, "suspend")).body, { state: "suspended" });
    assert.deepEqual(keysOf(w), ["meta:suspended"]);
    assert.deepEqual((await send(w, "unsuspend")).body, { state: "resumed" });
    assert.deepEqual(keysOf(w), []);
    assert.ok(logs.some((line) => line.includes("SUSPENSION_UNREADABLE")));
  });

  it("follows the delivery after any other failure", async () => {
    const w = worker();
    w.deps.now = () => {
      throw new TypeError("no clock");
    };
    assert.deepEqual((await send(w, "suspend")).body, { state: "suspended" });
    assert.ok(logs.some((line) => line.includes("WORKER_FAILED")));
  });

  it("is removed when GitHub no longer has it", async () => {
    const { w, socket } = await ready(installation(false), { status: 404 });
    assert.deepEqual((await send(w, "suspend")).body, { state: "removed" });
    assert.deepEqual(keysOf(w), []);
    assert.equal(socket.closed?.code, 4001);
  });
});

describe("installation_repositories", () => {
  const removed = (...names: unknown[]) => ({
    action: "removed",
    repositories_removed: names.map((full_name) => ({ full_name })),
  });

  it("withdraws a repository's registrations, queued jobs and limit", async () => {
    const w = worker();
    const real = w.deps.fetch;
    w.deps.fetch = async (input, init) => {
      const auth = new Headers(init?.headers).get("authorization");
      return new URL(input as string).pathname === "/user" && auth === "Bearer ghu_bob"
        ? Response.json({ id: bobId, login: "bob" })
        : real(input, init);
    };
    await registerRepo(w);
    await registerRepo(w, "acme/app", "ghu_bob");
    await registerRepo(w, "acme/lib");
    const key = await checkIn(w);
    const socket = await connect(w, key);
    const started = await addJob(w, key, agent(1));
    const queued = await addJob(w, key, agent(2));
    const other = await addJob(w, key, agent(3, "acme/lib"));
    await knownLimit(w);
    await knownLimit(w, 60, "acme/lib");

    const answer = await webhook(w, "installation_repositories", removed("Acme/App"));
    assert.deepEqual(answer.body, { state: "withdrawn", repos: 1 });
    const left = keysOf(w).filter((item) => /^(repo|reg|limit|job):/.test(item));
    assert.deepEqual(left, [
      `job:${started.body.id as string}`,
      `job:${other.body.id as string}`,
      "limit:acme/lib",
      `reg:${ownerId}:acme/lib`,
      `repo:acme/lib:${ownerId}`,
    ].sort());
    assert.ok(!keysOf(w).includes(`job:${queued.body.id as string}`));
    assert.deepEqual(jobIds(socket), [started.body.id]);
    const later = await webhook(w, "issues", issuePayload(4));
    assert.equal(later.body.code, "REPO_NOT_REGISTERED");
  });

  it("skips what is no repository name and ignores added ones", async () => {
    const w = worker();
    await registerRepo(w);
    const kept = keysOf(w);
    const bad = removed(undefined, "a/b/c", "acme", "acme/..");
    const answer = await webhook(w, "installation_repositories", bad);
    assert.deepEqual(answer.body, { state: "withdrawn", repos: 0 });
    assert.equal(logs.filter((line) => line.includes("REPO_UNKNOWN")).length, 4);
    for (const payload of [{ action: "removed" }, { action: "removed",
      repositories_removed: [null] }]) {
      const empty = await webhook(w, "installation_repositories", payload);
      assert.deepEqual(empty.body, { state: "withdrawn", repos: 0 });
    }
    const added = await webhook(w, "installation_repositories", { action: "added" });
    assert.equal(added.body.code, "EVENT_IGNORED");
    assert.deepEqual(keysOf(w), kept);
  });
});

describe("a job's title", () => {
  it("comes from the delivery and reaches neither host nor status", async () => {
    const w = worker();
    await registerRepo(w);
    const key = await checkIn(w);
    const titleOf = (number: number) =>
      [...w.state.storage.data.values()]
        .map((value) => value as { subject?: { issue?: number }; title?: string })
        .find((value) => value.subject?.issue === number)?.title;
    await webhook(w, "issues", issuePayload(1, { title: "First" }));
    await webhook(w, "issues", issuePayload(1, { title: "Second" }));
    await webhook(w, "issues", issuePayload(1));
    assert.equal(titleOf(1), "Second");
    for (const [number, title] of [[2, " "], [3, "x".repeat(257)], [4, 5]] as const) {
      await webhook(w, "issues", issuePayload(number, { title }));
      assert.equal(titleOf(number), undefined);
    }
    await addJob(w, key, agent(5));
    assert.equal(titleOf(5), undefined);
    const socket = await connect(w, key, { claude: 9 });
    assert.ok(socket.sent.some((line) => line.includes('"issue":1')));
    assert.ok(socket.sent.every((line) => !line.includes("Second")));
    assert.ok(!JSON.stringify(await status(w, key)).includes("Second"));
  });
});
