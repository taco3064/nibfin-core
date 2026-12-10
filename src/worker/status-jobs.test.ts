// The jobs `GET /status` lists: every queued and running one, with its host and the
// reason it is not progressing, agreeing with what the Worker starts.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import {
  addJob,
  call,
  checkIn,
  connect,
  done,
  userToken,
  issuePayload,
  jobIds,
  registerRepo,
  settingRoutes,
  webhook,
  type Worker,
} from "./drive-worker.test.ts";
import {
  type FakeSocket,
  fakeWorker,
  ownerId,
  type Reply,
  appConfig,
} from "./fake-worker.test.ts";
import type { Job } from "./queue.ts";

let logMock: ReturnType<typeof mock.method>;

beforeEach(() => {
  logMock = mock.method(console, "log", () => {});
});

afterEach(() => {
  logMock.mock.restore();
});

const owner: Reply = { status: 200, body: { id: ownerId, login: "ann" } };
const worker = () =>
  fakeWorker({
    routes: { "GET /user": owner, ...settingRoutes() },
    config: appConfig,
  });

/** The limit of a repository that sets none. */
const offlineLimitMs = 60 * 60 * 1000;

const agent = (issue: number, stage = "shape") =>
  ({ repo: "acme/app", issue, stage, assignee: ownerId });

const item = (issue: number, stage: string, rest: Record<string, unknown>) =>
  ({ repo: "acme/app", issue, stage, ...rest });
const queued = (waiting: string) => ({ state: "queued", waiting });
const onLaptop = { state: "running", host: "laptop", online: true };
const lostLaptop = {
  state: "running",
  host: "laptop",
  online: false,
  waiting: "HOST_OFFLINE",
};

/** The listed jobs, after checking that they agree with the rest of the answer. */
async function listed(w: Worker, key: string) {
  const { status, body } = await call(w, "/status", { token: key });
  assert.equal(status, 200);
  const items = body.jobs as Array<Record<string, unknown>>;
  for (const state of ["queued", "running"]) {
    assert.equal(items.filter((entry) => entry.state === state).length, body[state]);
  }
  const hosts = body.hosts as Array<{ name: string; online: boolean }>;
  for (const entry of items) {
    const known = hosts.find(({ name }) => name === entry.host);
    assert.equal(entry.online ?? false, known?.online ?? false);
  }
  return items;
}

async function ready(slots: Record<string, number> = { claude: 1 }) {
  const w = worker();
  await registerRepo(w);
  const key = await checkIn(w);
  const socket = await connect(w, key, slots);
  return { w, key, socket };
}

async function drop(w: Worker, socket: FakeSocket) {
  socket.closed = { code: 1006 };
  await w.service.closed(socket);
}

const stored = (w: Worker) =>
  [...w.state.storage.data].filter(([key]) => key.startsWith("job:"));

const push = {
  repository: { full_name: "acme/app", default_branch: "main" },
  ref: "refs/heads/main",
  after: "abc",
};

describe("status jobs", () => {
  it("is an empty list for an empty queue", async () => {
    const { w, key } = await ready();
    assert.deepEqual(await listed(w, key), []);
  });

  it("lists every job in arrival order with its reason", async () => {
    const { w, key, socket } = await ready();
    await addJob(w, key, agent(5, "deliver"));
    await addJob(w, key, agent(5, "route"));
    await addJob(w, key, agent(6));
    await webhook(w, "push", push);
    assert.deepEqual(await listed(w, key), [
      item(5, "deliver", onLaptop),
      item(5, "route", queued("EARLIER_JOB")),
      item(6, "shape", queued("NO_FREE_SLOT")),
      { repo: "acme/app", sha: "abc", stage: "route", ...onLaptop },
    ]);
    assert.equal(jobIds(socket).length, 2);
  });

  it("says NO_HOST without a host, and EARLIER_JOB behind it", async () => {
    const w = worker();
    await registerRepo(w);
    const key = await checkIn(w);
    await addJob(w, key, agent(1));
    await addJob(w, key, agent(1, "route"));
    await webhook(w, "push", push);
    assert.deepEqual(await listed(w, key), [
      item(1, "shape", queued("NO_HOST")),
      item(1, "route", queued("EARLIER_JOB")),
      { repo: "acme/app", sha: "abc", stage: "route", ...queued("NO_HOST") },
    ]);
  });

  it("says NO_FREE_SLOT on a host that declares no slots", async () => {
    const { w, key } = await ready({});
    await addJob(w, key, agent(1));
    assert.deepEqual(await listed(w, key), [item(1, "shape", queued("NO_FREE_SLOT"))]);
  });

  it("says NEXT_EVENT for a job that could start, and starts nothing", async () => {
    const { w, key, socket } = await ready();
    // Stored, but the request ended before the queue moved on.
    const left: Job = {
      id: "left",
      seq: 1,
      queuedAt: 0,
      repo: "acme/app",
      subject: { issue: 1 },
      stage: "shape",
      writers: [],
      unconditional: true,
    };
    await w.storage.put("job:left", left);
    assert.deepEqual(await listed(w, key), [item(1, "shape", queued("NEXT_EVENT"))]);
    assert.deepEqual(jobIds(socket), []);
    await webhook(w, "ping", {});
    await connect(w, key);
    assert.deepEqual(await listed(w, key), [item(1, "shape", onLaptop)]);
  });

  it("keeps a job past the offline limit until an event takes it back", async () => {
    const { w, key, socket } = await ready();
    const spare = await checkIn(w, "desktop");
    await addJob(w, key, agent(1));
    await addJob(w, key, agent(2));
    await drop(w, socket);
    w.deps.clock.now += offlineLimitMs + 1;
    const before = stored(w);
    const calls = w.deps.calls.length;
    const items = [item(1, "shape", lostLaptop), item(2, "shape", queued("NO_HOST"))];
    assert.deepEqual(await listed(w, spare), items);
    assert.deepEqual(stored(w), before);
    // Reading calls GitHub for no job, only to know whether the host's user is the
    // admin and for the registered repository's setting.
    assert.deepEqual(w.deps.calls.slice(calls).map(({ url }) => url), [
      "/app/installations/42",
      "/repos/acme/app/installation",
      "/app/installations/42/access_tokens",
      "/repos/acme/app/contents/.nibfin/settings.json",
      "/repos/acme/app/contents/.nibfin.json",
    ]);

    // The reconnect of another host is an event: the job moves to it.
    await connect(w, spare);
    assert.deepEqual(await listed(w, spare), [
      item(1, "shape", { state: "running", host: "desktop", online: true }),
      item(2, "shape", queued("NO_FREE_SLOT")),
    ]);
  });

  it("counts a silently vanished host as offline, as the host list does", async () => {
    const w = worker();
    await registerRepo(w);
    const key = await checkIn(w);
    await connect(w, key, { claude: 1 }, { alive: true });
    await addJob(w, key, agent(1));
    w.deps.clock.now += 101_000;
    assert.deepEqual(await listed(w, key), [item(1, "shape", lostLaptop)]);
  });

  it("lists a running job whose host record is gone", async () => {
    const { w, key } = await ready();
    const spare = await checkIn(w, "desktop");
    await addJob(w, key, agent(1));
    // A revoke that stopped after removing the record.
    await w.storage.delete(`host:${ownerId}:laptop`);
    assert.deepEqual(await listed(w, spare), [item(1, "shape", lostLaptop)]);
  });

  it("drops a finished job", async () => {
    const { w, key, socket } = await ready();
    await addJob(w, key, agent(1));
    await done(w, key, jobIds(socket)[0] as string);
    assert.deepEqual(await listed(w, key), []);
  });

  it("holds nothing else of a job", async () => {
    const { w, key, socket } = await ready();
    await webhook(w, "issues", issuePayload(1, { assignees: [{ id: ownerId }] }));
    const answer = await call(w, "/status", { token: key });
    const items = answer.body.jobs as Array<Record<string, unknown>>;
    assert.deepEqual(items, [item(1, "route", onLaptop)]);
    const text = JSON.stringify(answer.body);
    for (const secret of [key, userToken, `${ownerId}:laptop`, ...jobIds(socket)]) {
      assert.ok(!text.includes(secret as string));
    }
  });

  it("needs a host key", async () => {
    const { w } = await ready();
    const answer = await call(w, "/status");
    assert.equal(answer.status, 401);
    assert.equal(answer.body.jobs, undefined);
  });

  it("waits for the member's host beside another member's idle slot", async () => {
    const user = (id: number, login: string): Reply =>
      ({ status: 200, body: { id, login } });
    const w = fakeWorker({
      config: appConfig,
      organization: true,
      routes: {
        ...settingRoutes(),
        "GET /user": [user(1, "ann"), user(1, "ann"), user(2, "bob")],
        "GET /user/memberships/orgs/acme": {
          status: 200,
          body: { state: "active", role: "member" },
        },
      },
    });
    await registerRepo(w);
    const ann = await checkIn(w);
    const bob = await checkIn(w, "bobs");
    const socket = await connect(w, ann);
    // One job with no Assignee, to be taken back, and one assigned to the same member.
    await webhook(w, "issues", issuePayload(1, { assignees: [] }));
    await drop(w, socket);
    await webhook(w, "issues", issuePayload(2, { assignees: [{ id: 1 }] }));
    await connect(w, bob);
    await registerRepo(w);
    w.deps.clock.now += offlineLimitMs + 1;
    await webhook(w, "ping", {});
    assert.deepEqual(await listed(w, bob), [
      item(1, "route", queued("NO_HOST")),
      item(2, "route", queued("NO_HOST")),
    ]);
  });
});

describe("worker verify jobs", () => {
  const verify = { repo: "acme/app", stage: "verify" };

  it("queues one per repository and lists it without an Issue or commit", async () => {
    const w = worker();
    await registerRepo(w);
    const key = await checkIn(w);
    const socket = await connect(w, key);
    const first = await addJob(w, key, verify);
    assert.equal(first.status, 202);
    const queued = await addJob(w, key, verify);
    const merged = await addJob(w, key, verify);
    assert.equal(merged.body.id, queued.body.id);
    assert.deepEqual(jobIds(socket), [first.body.id]);
    const [message] = socket.messages().filter(({ type }) => type === "job");
    assert.deepEqual(
      [message.stage, "issue" in message, "sha" in message, "verify" in message],
      ["verify", false, false, false],
    );
    const status = await call(w, "/status", { token: key });
    const items = status.body.jobs as Array<Record<string, unknown>>;
    assert.deepEqual(items.map((item) => Object.keys(item).slice(0, 2)), [
      ["repo", "stage"],
      ["repo", "stage"],
    ]);
  });

  it("takes only the repository and the stage, of a registered repository",
    async () => {
      const w = worker();
      await registerRepo(w);
      const key = await checkIn(w);
      for (const extra of [{ issue: 1 }, { reason: "x" }, { assignee: null }]) {
        const answer = await addJob(w, key, { ...verify, ...extra });
        assert.deepEqual([answer.status, answer.body.code], [400, "JOB_INVALID"]);
      }
      const other = await addJob(w, key, { ...verify, repo: "acme/lib" });
      assert.deepEqual([other.status, other.body.code], [404, "REPO_NOT_REGISTERED"]);
    });
});
