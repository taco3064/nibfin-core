import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { aliveLimitMs, aliveMessage } from "./alive.ts";
import {
  addJob,
  call,
  checkIn,
  connect,
  counts,
  done,
  issuePayload,
  jobIds,
  registerRepo,
  webhook,
  type Worker,
} from "./drive-worker.test.ts";
import { type FakeSocket, fakeWorker, ownerId, appConfig } from "./fake-worker.test.ts";
import { installationState } from "./removal.ts";
import { Service } from "./service.ts";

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

const worker = () =>
  fakeWorker({
    routes: { "GET /user": { status: 200, body: { id: ownerId, login: "ann" } } },
  });

/** Connects a host that sends signs of life. */
const connectAlive = (w: Worker, key: string, slots = { claude: 1 }) =>
  connect(w, key, slots, { alive: true });

/** Cloudflare answers the host's sign of life now, without calling the service. */
const sign = (w: Worker, socket: FakeSocket) =>
  w.state.signs.set(socket, w.deps.clock.now);

describe("worker signs of life", () => {
  const silent = { code: 4002, reason: "HOST_SILENT" };
  const online = async (w: Worker) =>
    ((await counts(w)).hosts as { online: number }).online;

  it("drops a vanished host from the count and status after the limit", async () => {
    for (const read of ["count", "status"]) {
      const w = worker();
      await registerRepo(w);
      const key = await checkIn(w);
      const socket = await connectAlive(w, key);
      assert.deepEqual(socket.sent, [aliveMessage]);
      const { body } = await webhook(w, "issues", issuePayload(1));
      w.deps.clock.now += 25_000;
      sign(w, socket);
      w.deps.clock.now += aliveLimitMs;
      assert.equal(await online(w), 1);
      assert.equal(socket.closed, undefined);
      w.deps.clock.now += 1;
      await (read === "count" ? counts(w) : call(w, "/status", { token: key }));
      assert.deepEqual(socket.closed, silent);
      const live = await counts(w);
      assert.deepEqual(live.hosts, { online: 0, total: 1 });
      assert.deepEqual(live.slots, {});
      assert.equal(live.running, 1);
      const status = await call(w, "/status", { token: key });
      assert.deepEqual(status.body.hosts, [
        {
          name: "laptop",
          login: "ann",
          online: false,
          slots: {},
          verification: 0,
          shared: { total: 0, busy: 0 },
          busy: 1,
        },
      ]);
      assert.deepEqual(jobIds(socket), [body.id]);
      const lines = logs.filter((line) => line.includes("HOST_SILENT"));
      assert.equal(lines.length, 1);
      assert.deepEqual(Object.keys(JSON.parse(lines[0]) as object), ["code", "host"]);
      logs = [];
    }
  });

  it("counts the limit from hello while no sign has come", async () => {
    const w = worker();
    const key = await checkIn(w);
    const socket = await connectAlive(w, key);
    w.deps.clock.now += aliveLimitMs;
    assert.equal(await online(w), 1);
    w.deps.clock.now += 1;
    assert.equal(await online(w), 0);
    assert.deepEqual(socket.closed, silent);
  });

  it("keeps an idle live host online for hours, also after hibernation", async () => {
    const w = worker();
    const key = await checkIn(w);
    const socket = await connectAlive(w, key);
    for (let elapsed = 0; elapsed < 5 * 3_600_000; elapsed += 25_000) {
      w.deps.clock.now += 25_000;
      sign(w, socket);
    }
    w.deps.clock.now += 24_000;
    assert.equal(await online(w), 1);
    const woken = new Service(
      installationState(w.state), appConfig, w.deps, w.sockets);
    assert.equal(await online({ ...w, service: woken }), 1);
    assert.equal(socket.closed, undefined);
  });

  it("gives a job to another host, not to a silent host's free slot", async () => {
    const w = worker();
    await registerRepo(w);
    const gone = await connectAlive(w, await checkIn(w));
    const key = await checkIn(w, "desktop");
    const live = await connectAlive(w, key);
    w.deps.clock.now += aliveLimitMs + 1;
    sign(w, live);
    const job = (issue: number) =>
      addJob(w, key, { repo: "acme/app", issue, stage: "shape", assignee: ownerId });
    const first = await job(1);
    const second = await job(2);
    assert.deepEqual(gone.closed, silent);
    assert.deepEqual(jobIds(gone), []);
    assert.deepEqual(jobIds(live), [first.body.id]);
    assert.equal((await counts(w)).queued, 1);
    await done(w, key, first.body.id as string);
    assert.deepEqual(jobIds(live), [first.body.id, second.body.id]);
  });

  it("queues jobs in order while the only host is silent", async () => {
    const w = worker();
    await registerRepo(w);
    const key = await checkIn(w);
    const gone = await connectAlive(w, key);
    w.deps.clock.now += aliveLimitMs + 1;
    const first = await webhook(w, "issues", issuePayload(1));
    const second = await webhook(w, "issues", issuePayload(2));
    assert.deepEqual(jobIds(gone), []);
    const again = await connectAlive(w, key);
    assert.deepEqual(jobIds(again), [first.body.id, second.body.id]);
  });

  it("keeps a vanished host's started job and replays it on reconnect", async () => {
    const w = worker();
    await registerRepo(w);
    const key = await checkIn(w);
    const spare = await checkIn(w, "desktop");
    const first = await connectAlive(w, key);
    const job = (issue: number) =>
      addJob(w, key, { repo: "acme/app", issue, stage: "shape", assignee: ownerId });
    const started = await job(1);
    w.deps.clock.now += aliveLimitMs + 1;
    const waiting = await job(2);
    const other = await connectAlive(w, spare);
    assert.deepEqual(jobIds(other), [waiting.body.id]);
    const queued = await job(3);
    const again = await connectAlive(w, key, { claude: 2 });
    assert.deepEqual(jobIds(first), [started.body.id]);
    // The replay waits for a read of the repository's offline limit, which fails here,
    // so it comes after the newly started job.
    assert.deepEqual(jobIds(again), [queued.body.id, started.body.id]);
    assert.equal(await online(w), 2);
  });

  it("does not count a dropped socket again for a late sign", async () => {
    const w = worker();
    await registerRepo(w);
    const key = await checkIn(w);
    const socket = await connectAlive(w, key);
    w.state.lingerClosed = true;
    w.deps.clock.now += aliveLimitMs + 1;
    assert.equal(await online(w), 0);
    assert.ok(w.state.getWebSockets().includes(socket));
    sign(w, socket);
    assert.equal(await online(w), 0);
    await webhook(w, "issues", issuePayload(1));
    assert.equal((await counts(w)).queued, 1);
    assert.equal(logs.filter((line) => line.includes("HOST_SILENT")).length, 1);
  });

  it("closes a socket of the earlier Worker code once", async () => {
    const w = worker();
    await registerRepo(w);
    const key = await checkIn(w);
    const socket = await connect(w, key);
    const { hostId, userId, slots } = socket.deserializeAttachment() as
      Record<string, unknown>;
    socket.serializeAttachment({ hostId, userId, slots });
    const { body } = await webhook(w, "issues", issuePayload(1));
    assert.deepEqual(socket.closed, silent);
    assert.deepEqual(socket.sent, []);
    // A live host of the earlier version dials again and says its plain hello.
    const again = await connect(w, key);
    assert.deepEqual(jobIds(again), [body.id]);
    assert.equal(await online(w), 1);
    assert.equal(again.closed, undefined);
  });

  it("keeps a host of the earlier version connected and offers it nothing", async () => {
    for (const extra of [{}, { alive: "true" }]) {
      const w = worker();
      await registerRepo(w);
      const key = await checkIn(w);
      const socket = await connect(w, key, { claude: 1 }, extra);
      assert.deepEqual(socket.sent, []);
      w.deps.clock.now += 10 * aliveLimitMs;
      const { body } = await webhook(w, "issues", issuePayload(1));
      assert.deepEqual(jobIds(socket), [body.id]);
      assert.equal(await online(w), 1);
    }
  });

  it("survives a failed offer and drops the socket after the limit", async () => {
    const w = worker();
    const key = await checkIn(w);
    const headers = { upgrade: "websocket" };
    await call(w, "/hosts/connect", { token: key, headers });
    const socket = w.state.accepted.at(-1)?.socket as FakeSocket;
    socket.failSend = true;
    const hello = { type: "hello", slots: { claude: 1 }, alive: true };
    await w.service.message(socket, JSON.stringify(hello));
    assert.equal(await online(w), 1);
    w.deps.clock.now += aliveLimitMs + 1;
    assert.equal(await online(w), 0);
    assert.deepEqual(socket.closed, silent);
  });
});
