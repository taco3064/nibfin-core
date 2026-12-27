// What the Worker tells a host about jobs that wait for one of its places, so that a
// host of several installations can give its places in turn (Proposal R5.97).
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { Dispatch } from "./dispatch.ts";
import {
  addJob,
  call,
  checkIn,
  connect,
  done,
  jobIds,
  knownLimit,
  registerRepo,
  userToken,
  webhook,
  type Worker,
} from "./drive-worker.test.ts";
import { type FakeSocket, fakeWorker, ownerId } from "./fake-worker.test.ts";
import { declaredCounts } from "./host-messages.ts";
import { HostSockets } from "./host-sockets.ts";
import { jobKey, suspendedKey } from "./keys.ts";
import type { HostView, Job } from "./queue.ts";
import { nothingWaits, waitingNotices } from "./waiting-notices.ts";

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

const target = "b".repeat(40);
const hostId = `${ownerId}:laptop`;

/** The notices a socket got, as `[agent, verification]`. */
const notices = (socket: FakeSocket) =>
  socket.messages().flatMap(({ type, agent, verification }) =>
    (type === "waiting" ? [[agent, verification]] : []));
const last = (socket: FakeSocket) => notices(socket).at(-1);

const shape = (issue: number, repo = "acme/app") =>
  ({ repo, issue, stage: "shape", assignee: ownerId });

function job(seq: number, extra: Partial<Job> = {}): Job {
  return {
    id: `00000000-0000-4000-8000-00000000000${seq}`,
    seq,
    queuedAt: 0,
    repo: "acme/app",
    subject: { issue: seq },
    stage: "shape",
    writers: [],
    unconditional: true,
    assignee: ownerId,
    ...extra,
  };
}

const stageJob = (seq: number, repo: string): Job => job(seq, {
  repo,
  subject: { verify: true },
  stage: "verify",
  assignee: undefined,
  verifyStage: { stage: "test", target },
});

const seed = async (w: Worker, ...jobs: Job[]) => {
  for (const item of jobs) {
    await w.storage.put(jobKey(item.id), item);
  }
};

/** Sends a `hello` that takes notices, with `jobs` agent places. */
const hello = (w: Worker, socket: FakeSocket, jobs: number, verification = 0) =>
  w.service.message(socket, JSON.stringify(
    { type: "hello", slots: { claude: jobs }, verification, waiting: true }));

/** A host of the owner that takes notices and has `jobs` agent places. */
async function host(jobs = 0, verification = 0, name = "laptop") {
  const w = fakeWorker({ routes: {
    "GET /user": { status: 200, body: { id: ownerId, login: "ann" } },
  } });
  await registerRepo(w);
  const key = await checkIn(w, name);
  const socket = await connect(
    w, key, { claude: jobs }, { verification, waiting: true });
  return { w, key, socket };
}

const dispatchOf = (w: Worker) => {
  const now = () => w.deps.now();
  return new Dispatch(w.storage, now, new HostSockets(w.installation, now));
};

describe("waitingNotices", () => {
  const view = (id: string, jobs: number, verification = 0): HostView =>
    ({ id, userId: ownerId, ...declaredCounts([["claude", jobs]], undefined),
      verification });
  const users = new Map([["acme/app", new Map([[ownerId, 1]])]]);
  const registrants = { users, named: [] };
  const of = (jobs: Job[], hosts: HostView[]) =>
    Object.fromEntries(waitingNotices(jobs, hosts, registrants));
  const agent = { agent: true, verification: false };

  it("marks the hosts that may run a job that waits for a place", () => {
    assert.deepEqual(of([job(1), stageJob(2, "acme/app")], [view("h", 0)]),
      { h: { agent: true, verification: true } });
  });

  it("marks nothing for a light job, a later job or a job without a host", () => {
    const running = job(1, { host: "gone", startedAt: 1 });
    const jobs = [
      running,
      job(2, { subject: running.subject }),
      job(3, { assignee: 1 }),
      job(4, { stage: "route" }),
    ];
    assert.deepEqual(of(jobs, [view("h", 0)]), { h: nothingWaits });
  });

  it("is false only on the host that still has a planned start", () => {
    assert.deepEqual(of([job(1), job(2)], [view("free", 1), view("full", 0)]),
      { free: nothingWaits, full: agent });
  });

  it("is false while a job of the kind is held back on the host", () => {
    const held = job(1, { host: "h", startedAt: 1, provider: "claude", away: 1 });
    assert.deepEqual(of([held, job(2)], [view("h", 1), view("i", 0)]),
      { h: nothingWaits, i: agent });
    const light = { ...held, stage: "route" as const, provider: undefined };
    assert.deepEqual(of([light, job(2)], [view("h", 0)]), { h: agent });
  });
});

describe("the notices a host gets", () => {
  it("answers every hello and then sends only what changes", async () => {
    const { w, key, socket } = await host();
    assert.deepEqual(notices(socket), [[false, false]]);
    await addJob(w, key, shape(1));
    await addJob(w, key, shape(2));
    assert.deepEqual(notices(socket), [[false, false], [true, false]]);
    await hello(w, socket, 0);
    assert.deepEqual(notices(socket).slice(2), [[true, false]]);
  });

  it("sends the notice after the jobs, and withdraws it", async () => {
    const { w, key, socket } = await host(1);
    await addJob(w, key, shape(1));
    await addJob(w, key, shape(2));
    assert.deepEqual(socket.messages().slice(-2).map(({ type }) => type),
      ["job", "waiting"]);
    await done(w, key, jobIds(socket)[0] as string);
    assert.deepEqual(last(socket), [false, false]);
    assert.equal(jobIds(socket).length, 2);
  });

  it("withdraws it when the job starts on another host", async () => {
    const { w, key, socket } = await host();
    await addJob(w, key, shape(1));
    await connect(w, await checkIn(w, "desk"));
    assert.deepEqual(last(socket), [false, false]);
  });

  it("withdraws it when the job leaves with its repository", async () => {
    const { w, key, socket } = await host();
    await addJob(w, key, shape(1));
    await webhook(w, "installation_repositories", {
      action: "removed", repositories_removed: [{ id: 1, full_name: "acme/app" }],
    });
    assert.deepEqual(last(socket), [false, false]);
  });

  it("says nothing waits while the installation is suspended", async () => {
    const { w, key, socket } = await host();
    await addJob(w, key, shape(1));
    // The account cannot be read, so a suspension delivery's own action counts.
    const real = w.deps.fetch;
    w.deps.fetch = (input, init) => ((input as string).endsWith("/app/installations/42")
      ? Promise.resolve(new Response("{}", { status: 500 }))
      : real(input, init));
    await webhook(w, "installation", { action: "suspend" });
    assert.deepEqual(last(socket), [false, false]);
    await registerRepo(w);
    assert.equal(notices(socket).length, 3);
    await webhook(w, "installation", { action: "unsuspend" });
    assert.deepEqual(last(socket), [true, false]);
  });

  it("sends none to a host that does not take them", async () => {
    const { w, key, socket } = await host();
    for (const extra of [{}, { waiting: "true" }]) {
      const older = await connect(w, await checkIn(w, "desk"), {}, extra);
      await addJob(w, key, shape(1));
      await registerRepo(w);
      assert.deepEqual(notices(older), []);
    }
    assert.deepEqual(last(socket), [true, false]);
  });

  it("sends the state to a socket whose hello older code took", async () => {
    const { w, key, socket } = await host();
    const attachment = socket.deserializeAttachment() as Record<string, unknown>;
    delete attachment.takesNotices;
    delete attachment.notified;
    socket.serializeAttachment(attachment);
    await addJob(w, key, { repo: "acme/app", issue: 1, stage: "route" });
    assert.deepEqual(notices(socket), [[false, false], [false, false]]);
  });

  it("stores no notice that could not be sent", async () => {
    const { w, key, socket } = await host();
    socket.failSend = true;
    await addJob(w, key, shape(1));
    assert.ok(logs.some((line) => line.includes("WAITING_SEND_FAILED")));
    socket.failSend = false;
    await addJob(w, key, shape(2));
    assert.deepEqual(last(socket), [true, false]);
  });

  it("keeps quiet about a job a registration can start, until it must wait", async () => {
    const { w, socket } = await host(0, 1);
    await seed(w, stageJob(1, "acme/x"), stageJob(2, "acme/y"));
    await registerRepo(w, "acme/x");
    await registerRepo(w, "acme/y");
    assert.deepEqual(notices(socket), [[false, false]]);
    assert.deepEqual(jobIds(socket), []);
    // Another connection took the place, so the host declares none.
    await hello(w, socket, 0, 0);
    assert.deepEqual(last(socket), [false, true]);
  });

  it("does the same for an agent place", async () => {
    const { w, socket } = await host(1);
    await seed(w, job(1, { repo: "acme/x" }));
    await registerRepo(w, "acme/x");
    assert.deepEqual(notices(socket), [[false, false]]);
    assert.deepEqual(jobIds(socket), []);
  });

  it("announces a job a registration makes eligible on a full host", async () => {
    const { w, socket } = await host();
    await seed(w, job(1, { repo: "acme/x", assignee: undefined }));
    await registerRepo(w, "acme/x");
    assert.deepEqual(last(socket), [true, false]);
    await call(w, "/repos/acme/x", { method: "DELETE", token: userToken });
    assert.deepEqual(last(socket), [false, false]);
  });

  it("tells the hosts after an apply, also one that fails", async () => {
    const { w, socket } = await host();
    await seed(w, job(1));
    const failing = new Request("https://worker.example/", { method: "POST" });
    const apply = () => w.service.init(42, failing, "acme", "app", "apply");
    const answer = await apply().then((response) => response.status, () => "threw");
    assert.notEqual(answer, 200);
    assert.deepEqual(last(socket), [true, false]);
    await w.service.init(42, failing, "acme", "app", "plan").catch(() => undefined);
    assert.equal(notices(socket).length, 2);
  });

  for (const how of ["takeBack", "release"] as const) {
    it(`tells the hosts when ${how} releases a held back job`, async () => {
      const { w, socket } = await host(1);
      const held = { host: hostId, startedAt: 1, provider: "claude", away: 1 };
      await seed(w, job(1, held), job(2));
      const dispatch = dispatchOf(w);
      if (how === "takeBack") {
        await knownLimit(w);
        await dispatch.takeBack();
      } else {
        await dispatch.release(() => true);
      }
      assert.deepEqual(last(socket), [true, false]);
    });
  }

  it("says nothing waits after a hello whose pump starts the job", async () => {
    const { w, socket } = await host();
    await knownLimit(w);
    await checkIn(w, "desk");
    await seed(w, job(1, {
      host: `${ownerId}:desk`, startedAt: 1, provider: "claude", offlineSince: 1,
    }));
    w.deps.clock.now += 24 * 60 * 60 * 1000;
    await knownLimit(w);
    await hello(w, socket, 1);
    assert.deepEqual(notices(socket).slice(1), [[true, false], [false, false]]);
    assert.equal(jobIds(socket).length, 1);
    assert.equal(await w.storage.get(suspendedKey), undefined);
  });
});
