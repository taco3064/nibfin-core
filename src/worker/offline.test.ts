import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { aliveLimitMs } from "./alive.ts";
import {
  addJob,
  appKey,
  call,
  checkIn,
  connect,
  done,
  issuePayload,
  jobIds,
  knownLimit,
  registerRepo,
  settingRoutes,
  webhook,
  type Worker,
} from "./drive-worker.test.ts";
import {
  type FakeSocket,
  fakeWorker,
  orgConfig,
  ownerId,
  type Reply,
  userConfig,
} from "./fake-worker.test.ts";
import type { Job } from "./queue.ts";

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

/** The limit of a repository that sets none. */
const offlineLimitMs = 60 * 60 * 1000;

const routes: Record<string, Reply | Reply[]> = {
  ...settingRoutes(),
  "GET /user": { status: 200, body: { id: ownerId, login: "ann" } },
  "GET /installation/repositories": {
    status: 200,
    body: { total_count: 1, repositories: [{ id: 1, full_name: "acme/app" }] },
  },
  "GET /users/nibfin-acme%5Bbot%5D": {
    status: 200,
    body: { login: "nibfin-acme[bot]", id: 7, type: "Bot" },
  },
};

/** A job id the Worker never gave out. */
const unknown = "0f8b6a52-3c1d-4e7f-9a2b-5c6d7e8f9a0b";

const worker = () =>
  fakeWorker({ routes, config: { ...userConfig, privateKey: appKey } });

const shape = (issue: number, assignee: number | null = ownerId) =>
  ({ repo: "acme/app", issue, stage: "shape", assignee });

/** The socket closes, as when the host loses its network, and Cloudflare says so. */
async function drop(w: Worker, socket: FakeSocket): Promise<void> {
  socket.closed = { code: 1006 };
  await w.service.closed(socket);
}

const jobs = (w: Worker) =>
  [...w.state.storage.data.entries()]
    .filter(([key]) => key.startsWith("job:"))
    .map(([, job]) => job as Job)
    .sort((a, b) => a.seq - b.seq);

const notices = (w: Worker) =>
  [...w.state.storage.data.keys()].filter((key) => key.startsWith("stop:"));

const stops = (socket: FakeSocket) =>
  socket.messages().flatMap(({ type, id }) => (type === "stop" ? [id] : []));

const token = (w: Worker, key: string, id: string) =>
  call(w, `/jobs/${id}/token`, { method: "POST", token: key });

/** Any event that wakes nothing. */
const ignored = (w: Worker) => webhook(w, "ping", {});

const pass = (w: Worker, ms = offlineLimitMs + 1) => (w.deps.clock.now += ms);

/** A host `laptop` that runs the Shape job of Issue 1. */
async function running(w = worker()) {
  await registerRepo(w);
  const key = await checkIn(w);
  const socket = await connect(w, key);
  const id = (await addJob(w, key, shape(1))).body.id as string;
  assert.deepEqual(jobIds(socket), [id]);
  return { w, key, socket, id };
}

describe("worker offline hosts before the limit", () => {
  it("replays a job once to a host back in time and restarts the count", async () => {
    const { w, key, socket, id } = await running();
    const start = w.deps.clock.now;
    await drop(w, socket);
    assert.equal(jobs(w)[0].offlineSince, start);
    pass(w, offlineLimitMs);
    await ignored(w);
    assert.equal(jobs(w)[0].offlineSince, start);
    const again = await connect(w, key);
    assert.deepEqual(jobIds(again), [id]);
    assert.deepEqual(stops(again), []);
    assert.equal(jobs(w)[0].offlineSince, undefined);
    pass(w);
    await drop(w, again);
    assert.equal(jobs(w)[0].offlineSince, w.deps.clock.now);
    pass(w, offlineLimitMs);
    await ignored(w);
    assert.deepEqual(jobs(w).map((job) => job.id), [id]);
  });

  it("records nothing for a socket that another one replaced", async () => {
    const { w, key, socket } = await running();
    await connect(w, key);
    await w.service.closed(socket);
    assert.equal(jobs(w)[0].offlineSince, undefined);
  });

  it("ignores a socket without an attachment", async () => {
    const { w } = await running();
    await w.service.closed(w.sockets.pair()[0]);
    assert.equal(jobs(w)[0].offlineSince, undefined);
  });

  it("counts a silent host from its last sign of life", async () => {
    for (const how of ["GET", "close"]) {
      const w = worker();
      await registerRepo(w);
      const key = await checkIn(w);
      const socket = await connect(w, key, { claude: 1 }, { alive: true });
      await addJob(w, key, shape(1));
      w.deps.clock.now += 25_000;
      const sign = w.deps.clock.now;
      w.state.signs.set(socket, sign);
      pass(w, aliveLimitMs + 1);
      if (how === "GET") {
        await call(w, "/live");
      } else {
        await drop(w, socket);
      }
      assert.equal(jobs(w)[0].offlineSince, sign);
      // The close that follows a drop does not move the time.
      await drop(w, socket);
      assert.equal(jobs(w)[0].offlineSince, sign);
    }
  });

  it("counts a socket without a hello time from when it is found", async () => {
    const { w, socket } = await running();
    const { hostId, userId, slots } = socket.deserializeAttachment() as
      Record<string, unknown>;
    socket.serializeAttachment({ hostId, userId, slots });
    pass(w, 5);
    await call(w, "/live");
    assert.equal(jobs(w)[0].offlineSince, w.deps.clock.now);
  });
});

describe("worker offline hosts past the limit", () => {
  it("moves a job to another host of the member under a new id", async () => {
    const { w, key, socket, id } = await running();
    const spare = await checkIn(w, "laptop-2");
    const other = await connect(w, spare);
    const later = (await addJob(w, key, { ...shape(1), stage: "deliver" })).body.id;
    await drop(w, socket);
    pass(w);
    // Reading takes nothing back.
    await call(w, "/live");
    await call(w, "/status", { token: spare });
    assert.deepEqual(jobIds(other), []);
    await ignored(w);
    const [next, waiting] = jobs(w);
    assert.notEqual(next.id, id);
    const spareId = `${ownerId}:laptop-2`;
    assert.deepEqual([next.seq, next.host, waiting.id], [1, spareId, later]);
    assert.equal(next.offlineSince, undefined);
    assert.deepEqual(jobIds(other), [next.id]);
    assert.equal(other.messages().at(-1)?.member, undefined);
    assert.ok(logs.some((line) => line.includes("JOB_TAKEN_BACK")));

    // The old run gets no token and its report changes nothing.
    assert.equal((await token(w, key, id)).body.code, "JOB_NOT_YOURS");
    assert.deepEqual(notices(w), [`stop:${ownerId}:laptop:${id}`]);
    // Another host cannot clear this host's notice.
    await done(w, spare, id);
    assert.equal(notices(w).length, 1);

    // The notice comes with every hello until the old host acks it.
    for (let i = 0; i < 2; i += 1) {
      const back = await connect(w, key);
      assert.deepEqual(back.messages(), [{ type: "stop", id }]);
    }
    assert.deepEqual((await done(w, key, id, "JOB_STOPPED")).body, { state: "done" });
    assert.deepEqual(notices(w), []);
    assert.deepEqual((await connect(w, key)).sent, []);
    assert.deepEqual((await call(w, "/status", { token: key })).body.records, []);
    assert.equal(jobs(w)[0].id, next.id);
  });

  it("takes the job back at its own host's reconnect, stop first", async () => {
    const { w, key, socket, id } = await running();
    await drop(w, socket);
    pass(w);
    const back = await connect(w, key);
    const [next] = jobs(w);
    assert.notEqual(next.id, id);
    assert.deepEqual(back.messages().map(({ type, id: sent }) => [type, sent]),
      [["stop", id], ["job", next.id]]);
    // The old run's late done leaves the new run alone.
    await done(w, key, id);
    assert.deepEqual(jobs(w).map((job) => job.id), [next.id]);
  });

  for (const event of ["webhook", "add", "done", "hello"]) {
    it(`checks the limit while handling a ${event}`, async () => {
      const { w, socket, id } = await running();
      const spare = await checkIn(w, "desktop");
      const other = await connect(w, spare, {});
      await drop(w, socket);
      pass(w);
      if (event === "webhook") {
        await webhook(w, "issues", issuePayload(9));
      } else if (event === "add") {
        await addJob(w, spare, shape(9));
      } else if (event === "done") {
        await done(w, spare, unknown);
      } else {
        await connect(w, spare, {});
      }
      assert.ok(!jobs(w).some((job) => job.id === id));
      assert.equal(jobs(w)[0].member, ownerId);
      // The member's other host has no slot, so the job waits.
      assert.ok(!jobIds(other).includes(jobs(w)[0].id));
    });
  }

  it("checks a known limit while handling a token, and reads none", async () => {
    const { w, socket, id } = await running();
    const spare = await checkIn(w, "desktop");
    await drop(w, socket);
    pass(w);
    const calls = w.deps.calls.length;
    await token(w, spare, unknown);
    assert.deepEqual(jobs(w).map((job) => job.id), [id]);
    assert.equal(w.deps.calls.length, calls);
    knownLimit(w);
    await token(w, spare, unknown);
    assert.ok(!jobs(w).some((job) => job.id === id));
  });

  it("refuses the done of the old run that is itself the first event", async () => {
    const { w, key, socket, id } = await running();
    await drop(w, socket);
    pass(w);
    knownLimit(w);
    assert.deepEqual((await done(w, key, id)).body, { state: "done" });
    assert.deepEqual(notices(w), []);
    assert.equal(jobs(w).length, 1);
    assert.deepEqual((await call(w, "/status", { token: key })).body.records, []);
  });

  it("takes back a stuck job one limit after first finding it offline", async () => {
    const { w, socket, id } = await running();
    // Closed under earlier Worker code: nothing recorded when.
    socket.closed = { code: 1006 };
    pass(w, 10 * offlineLimitMs);
    await ignored(w);
    assert.deepEqual([jobs(w)[0].id, jobs(w)[0].offlineSince], [id, w.deps.clock.now]);
    pass(w);
    await ignored(w);
    assert.notEqual(jobs(w)[0].id, id);
    assert.equal(jobs(w)[0].host, undefined);
  });

  it("merges a returned job with the queued one of its stage", async () => {
    const { w, key, socket, id } = await running();
    const queued = await addJob(w, key, { ...shape(1), reason: "review" });
    assert.equal(queued.body.state, "queued");
    await drop(w, socket);
    pass(w);
    await ignored(w);
    const all = jobs(w);
    assert.equal(all.length, 1);
    assert.deepEqual([all[0].seq, all[0].reason], [1, "review"]);
    assert.ok(![id, queued.body.id].includes(all[0].id));
  });

  it("keeps a job without an Assignee with its member", async () => {
    const user = (id: number, login: string): Reply => ({
      status: 200,
      body: { id, login },
    });
    const w = fakeWorker({
      config: { ...orgConfig, privateKey: appKey },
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
    await webhook(w, "issues", issuePayload(1, { assignees: [] }));
    const theirs = await connect(w, bob);
    await drop(w, socket);
    pass(w);
    await ignored(w);
    assert.deepEqual([jobs(w)[0].assignee, jobs(w)[0].member], [null, 1]);
    assert.deepEqual(jobIds(theirs), []);
    // A later wake that names another first Assignee moves it (R4.24).
    await webhook(w, "issues", issuePayload(1, { assignees: [{ id: 2 }] }));
    assert.deepEqual(jobIds(theirs), [jobs(w)[0].id]);
  });

  it("refuses a token for a job taken back while GitHub answered", async () => {
    const { w, key, id } = await running();
    const fetch = w.deps.fetch;
    w.deps.fetch = (input, init) => {
      w.state.storage.data.delete(`job:${id}`);
      return fetch(input, init);
    };
    const answer = await token(w, key, id);
    assert.equal(answer.body.code, "JOB_NOT_YOURS");
    assert.equal(answer.body.token, undefined);
  });

  it("leaves a stop that cannot be sent to the next hello", async () => {
    const { w, key, socket, id } = await running();
    await drop(w, socket);
    pass(w);
    await call(w, "/hosts/connect", { token: key, headers: { upgrade: "websocket" } });
    const broken = w.state.accepted.at(-1)!.socket;
    broken.failSend = true;
    await w.service.message(broken, JSON.stringify({ type: "hello", slots: {} }));
    await w.state.idle();
    assert.ok(logs.some((line) => line.includes("STOP_SEND_FAILED")));
    assert.deepEqual(stops(await connect(w, key)), [id]);
  });

  it("drops a revoked host's stop notices only", async () => {
    const { w, key, socket } = await running();
    await drop(w, socket);
    pass(w);
    await ignored(w);
    w.state.storage.data.set(`stop:${ownerId}:laptop-2:other`, "other");
    await call(w, "/hosts/self", { method: "DELETE", token: key });
    assert.deepEqual(notices(w), [`stop:${ownerId}:laptop-2:other`]);
  });
});
