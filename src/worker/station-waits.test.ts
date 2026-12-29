// A job the Worker sent to a station that has no free place for it: what the station
// says of it in `hello`, and how every answer then lists and counts it.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import {
  addJob,
  call,
  checkIn,
  connect,
  jobIds,
  registerRepo,
  settingRoutes,
  type Worker,
} from "./drive-worker.test.ts";
import {
  appConfig,
  type FakeSocket,
  fakeWorker,
  ownerId,
  type Reply,
} from "./fake-worker.test.ts";
import { HostSockets } from "./host-sockets.ts";
import { jobItems } from "./job-items.ts";
import { jobPrefix } from "./keys.ts";
import { liveSummary } from "./live.ts";
import type { HostView, Job } from "./queue.ts";
import { registrantsOf } from "./registry.ts";
import { shownState, stationWaits, waitingJobsOf } from "./station-waits.ts";
import { ownStations } from "./views-text.ts";
import type { Status } from "./views.ts";

let logMock: ReturnType<typeof mock.method>;
beforeEach(() => {
  logMock = mock.method(console, "log", () => {});
});
afterEach(() => logMock.mock.restore());

const owner: Reply = { status: 200, body: { id: ownerId, login: "ann" } };

/** A station with `places` for agent jobs and one for a verification stage. */
async function station(places: number) {
  const w = fakeWorker({
    routes: { "GET /user": owner, ...settingRoutes() },
    config: appConfig,
  });
  await registerRepo(w);
  const key = await checkIn(w);
  const declared = {
    slots: { claude: places },
    station: { jobs: places, providers: ["claude"] },
    verification: 1,
  };
  const socket = await connect(w, key, declared.slots, declared);
  /** Says `hello` again, now naming `waitingJobs`. */
  const report = async (waitingJobs?: unknown) => {
    await w.service.message(
      socket, JSON.stringify({ type: "hello", ...declared, waitingJobs }));
    await w.state.idle();
  };
  return { w, key, socket, report };
}

const shape = (issue: number) =>
  ({ repo: "acme/app", issue, stage: "shape", assignee: ownerId });

const stageWake = {
  repo: "acme/app",
  stage: "verify",
  verifyStage: { stage: "test", target: "b".repeat(40) },
};

async function status(w: Worker, key: string) {
  const answer = await call(w, "/status", { token: key });
  assert.equal(answer.status, 200);
  return answer.body as unknown as Status & {
    providers: Record<string, { busy: number }>;
    slots: Record<string, { total: number; busy: number }>;
    hosts: Array<Status["hosts"][number] & { busy: number; verification: number }>;
  };
}

async function live(w: Worker) {
  const jobs = [...(await w.storage.list<Job>({ prefix: jobPrefix })).values()];
  const sockets = new HostSockets(w.installation, () => w.deps.now());
  const connected = await sockets.connected();
  return liveSummary(w.storage, jobs, connected, ownerId);
}

/** `count` agent jobs of Issues 1 and on, all sent to the station, in order. */
async function sent(w: Worker, key: string, socket: FakeSocket, count: number) {
  for (let issue = 1; issue <= count; issue += 1) {
    await addJob(w, key, shape(issue));
  }
  const ids = jobIds(socket) as string[];
  assert.equal(ids.length, count);
  return ids;
}

const full = (issue: number) => ({
  repo: "acme/app",
  issue,
  stage: "shape",
  state: "queued",
  station: "laptop",
  waiting: "STATION_FULL",
});

describe("a job that waits on its station", () => {
  it("is queued everywhere in the reported case, and 5 of 5 overall", async () => {
    // The station has 5 places: 4 run this installation's jobs and 1 another's.
    const a = await station(5);
    const b = await station(1);
    const ids = await sent(a.w, a.key, a.socket, 5);
    await sent(b.w, b.key, b.socket, 1);
    await a.report([ids[4]]);

    const first = await status(a.w, a.key);
    assert.deepEqual(first.shared, { total: 4, busy: 4 });
    assert.deepEqual([first.queued, first.running], [1, 4]);
    assert.deepEqual(first.providers, { claude: { busy: 4 } });
    assert.deepEqual(first.slots, { claude: { total: 4, busy: 4 } });
    assert.deepEqual(first.hosts[0].shared, { total: 4, busy: 4 });
    assert.equal(first.hosts[0].busy, 4);
    assert.deepEqual(first.jobs.at(-1), full(5));

    const second = await status(b.w, b.key);
    assert.deepEqual(second.shared, { total: 1, busy: 1 });
    assert.deepEqual(ownStations([first, second], "ann"),
      { count: 1, total: 5, busy: 5 });

    const summary = await live(a.w);
    assert.deepEqual(summary.shared, { total: 4, busy: 4 });
    assert.deepEqual([summary.queued, summary.running], [1, 4]);
    assert.deepEqual(summary.jobs.map((job) => job.issue), [1, 2, 3, 4]);
  });

  it("runs in every answer once the station no longer names it", async () => {
    const { w, key, socket, report } = await station(2);
    const ids = await sent(w, key, socket, 2);
    await report([ids[1]]);
    assert.equal((await status(w, key)).running, 1);
    await report();
    const after = await status(w, key);
    assert.deepEqual(after.shared, { total: 2, busy: 2 });
    assert.deepEqual([after.queued, after.running], [0, 2]);
  });

  it("shows no free place, and keeps what runs past a lowered limit", async () => {
    const { w, key, socket } = await station(4);
    const ids = await sent(w, key, socket, 4);
    await w.service.message(socket, JSON.stringify({
      type: "hello",
      slots: { claude: 2 },
      station: { jobs: 2, providers: ["claude"] },
      waitingJobs: [ids[3]],
    }));
    assert.deepEqual((await status(w, key)).shared, { total: 2, busy: 3 });
  });

  it("counts a verification stage apart from the agent jobs", async () => {
    const { w, key, socket, report } = await station(2);
    await sent(w, key, socket, 1);
    await addJob(w, key, stageWake);
    await report([jobIds(socket).at(-1)]);
    const answer = await status(w, key);
    assert.deepEqual(answer.verification, { total: 0, busy: 0 });
    assert.equal(answer.hosts[0].verification, 0);
    assert.deepEqual(answer.shared, { total: 2, busy: 1 });
    assert.deepEqual([answer.queued, answer.running], [1, 1]);
    assert.equal(answer.jobs.at(-1)!.waiting, "STATION_FULL");
  });

  it("keeps its place for dispatch and the Issue's later jobs", async () => {
    const { w, key, socket, report } = await station(1);
    const [id] = await sent(w, key, socket, 1);
    await report([id]);
    await addJob(w, key, { ...shape(1), stage: "deliver" });
    await addJob(w, key, shape(2));
    assert.deepEqual((await status(w, key)).jobs.map((job) => job.waiting),
      ["STATION_FULL", "EARLIER_JOB", "NO_FREE_SLOT"]);
    assert.ok(jobIds(socket).every((sentId) => sentId === id));
  });

  it("ignores ids of no job here and a report that is not a list", async () => {
    const { w, key, socket, report } = await station(1);
    const [id] = await sent(w, key, socket, 1);
    for (const value of [[crypto.randomUUID()], id, { id }, ["x", 7]]) {
      await report(value);
      assert.equal(socket.closed, undefined);
      assert.equal((await status(w, key)).running, 1);
    }
  });
});

const hostView = (id: string, waitingJobs?: string[]): HostView => ({
  id,
  userId: ownerId,
  station: { jobs: 1, providers: ["claude"] },
  slots: [["claude", 1]],
  ...(waitingJobs === undefined ? {} : { waitingJobs }),
});

const job = (extra: Partial<Job> = {}): Job => ({
  id: "j",
  seq: 1,
  queuedAt: 0,
  repo: "acme/app",
  subject: { issue: 1 },
  stage: "shape",
  writers: [],
  unconditional: true,
  ...extra,
});

describe("a station's report", () => {
  it("counts only for a job started on the connected host that made it", () => {
    const started = job({ host: "h", provider: "claude", startedAt: 1 });
    const waits = (jobs: Job[], hosts: HostView[]) => [...stationWaits(jobs, hosts)];
    assert.deepEqual(waits([started], [hostView("h", ["j"])]), ["j"]);
    assert.deepEqual(waits([started], [hostView("h")]), []);
    assert.deepEqual(waits([started], [hostView("h"), hostView("g", ["j"])]), []);
    assert.deepEqual(waits([started], []), []);
    assert.deepEqual(waits([job()], [hostView("h", ["j"])]), []);
    assert.deepEqual(shownState([job()], [hostView("h", ["j"])]).jobs, [job()]);
  });

  it("keeps a waiting job's reason while the installation is suspended", async () => {
    const { w } = await station(1);
    const started = job({ host: "h", provider: "claude", startedAt: 1 });
    const registrants = await registrantsOf(w.storage, ["acme/app"]);
    const [item] = jobItems([started], [hostView("h", ["j"])], registrants, true);
    assert.equal(item.waiting, "STATION_FULL");
    const [offline] = jobItems([started], [], registrants, false);
    assert.equal(offline.waiting, "HOST_OFFLINE");
  });

  it("keeps at most 128 distinct job ids", () => {
    const ids = Array.from({ length: 130 }, () => crypto.randomUUID());
    assert.deepEqual(waitingJobsOf([ids[0], ids[0], "no", 1, null]), [ids[0]]);
    assert.deepEqual(waitingJobsOf(ids), ids.slice(0, 128));
    for (const value of [undefined, null, "x", {}, [], ["A".repeat(36)]]) {
      assert.equal(waitingJobsOf(value), undefined);
    }
  });
});
