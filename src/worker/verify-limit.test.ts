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
  settingRoutes,
  webhook,
  type Worker,
} from "./drive-worker.test.ts";
import { type FakeSocket, fakeWorker, ownerId } from "./fake-worker.test.ts";
import type { Job, JobRecord } from "./queue.ts";

let logMock: ReturnType<typeof mock.method>;
beforeEach(() => {
  logMock = mock.method(console, "log", () => {});
});
afterEach(() => logMock.mock.restore());

const routes = {
  ...settingRoutes(),
  "GET /user": { status: 200, body: { id: ownerId, login: "ann" } },
};
const minute = 60 * 1000;
const target = "b".repeat(40);
const stageId = "0f8b6a52-3c1d-4e7f-9a2b-5c6d7e8f9a0b";

const values = <T>(w: Worker, prefix: string) =>
  [...w.state.storage.data.entries()]
    .filter(([key]) => key.startsWith(prefix))
    .map(([, value]) => value as T);
const jobs = (w: Worker) => values<Job>(w, "job:");
const entries = (w: Worker) => values<{ at: number }>(w, "linelimit:");
const records = (w: Worker) =>
  values<JobRecord | { records: JobRecord[] }>(w, "rec:")
    .flatMap((value) => ("records" in value ? value.records : [value]));
const stops = (socket: FakeSocket) =>
  socket.messages().flatMap(({ type, id }) => (type === "stop" ? [id] : []));
const later = (w: Worker, minutes: number) => {
  w.deps.clock.now += minutes * minute;
};

const wakeLine = (w: Worker, key: string) =>
  addJob(w, key, { repo: "acme/app", stage: "verify" });
/** Any event that wakes nothing of the line. */
const event = (w: Worker) => webhook(w, "ping", {});

const setLimit = (w: Worker, key: string, id: string, minutes: unknown) =>
  call(w, `/jobs/${id}/limit`, { method: "POST", token: key, json: { minutes } });

/** A registered repository, a connected host and the pass it runs. */
async function setup() {
  const w = fakeWorker({ routes });
  await registerRepo(w);
  const key = await checkIn(w);
  const socket = await connect(w, key, { claude: 1 }, { verification: 1 });
  const { body } = await wakeLine(w, key);
  const pass = body.id as string;
  assert.ok(jobIds(socket).includes(pass));
  return { w, key, socket, pass };
}

/** A stage job of `timeoutMinutes` that started now on the host. */
async function stage(w: Worker, timeoutMinutes?: number) {
  const job: Job = {
    id: stageId, seq: 9, queuedAt: 0, repo: "acme/app", subject: { verify: true },
    stage: "verify", writers: [], unconditional: true, host: `${ownerId}:laptop`,
    startedAt: w.deps.clock.now,
    verifyStage: { stage: "test", target, timeoutMinutes },
  };
  await w.storage.put(`job:${job.id}`, job);
}

describe("the limit of a workflow stage in the Worker", () => {
  it("queues a pass at the first event after it, then only after as long", async () => {
    const { w, key, pass } = await setup();
    assert.equal((await setLimit(w, key, pass, 15)).status, 200);
    await done(w, key, pass, "success");
    assert.equal(entries(w).length, 1);
    later(w, 14);
    await event(w);
    assert.deepEqual(jobs(w), []);
    later(w, 1);
    await event(w);
    const [woken] = jobs(w);
    assert.equal(woken.verifyStage, undefined);
    assert.ok(woken.startedAt !== undefined);
    assert.equal(entries(w)[0].at, w.deps.clock.now + 15 * minute);
    await event(w);
    assert.equal(jobs(w).length, 1);
  });

  it("forgets it when a later pass ends well without setting it", async () => {
    const { w, key, pass } = await setup();
    await setLimit(w, key, pass, 15);
    await done(w, key, pass, "success");
    const next = (await wakeLine(w, key)).body.id as string;
    await done(w, key, next, "success");
    assert.deepEqual(entries(w), []);
  });

  it("keeps it when a later pass fails", async () => {
    const { w, key, pass } = await setup();
    await setLimit(w, key, pass, 15);
    await done(w, key, pass, "success");
    const next = (await wakeLine(w, key)).body.id as string;
    await done(w, key, next, "JOB_FAILED");
    assert.equal(entries(w).length, 1);
  });

  it("forgets it for a repository nobody registered any more", async () => {
    const { w, key, pass } = await setup();
    await setLimit(w, key, pass, 1);
    await done(w, key, pass, "success");
    await call(w, "/repos/acme/app", { method: "DELETE", token: "ghu_OWNER_TOKEN" });
    later(w, 2);
    await event(w);
    assert.deepEqual([entries(w), jobs(w)], [[], []]);
  });

  it("forgets it for a repository that left the installation", async () => {
    const { w, key, pass } = await setup();
    await setLimit(w, key, pass, 1);
    await done(w, key, pass, "success");
    await webhook(w, "installation_repositories", {
      action: "removed", repositories_removed: [{ full_name: "acme/app" }],
    });
    later(w, 2);
    await event(w);
    assert.deepEqual([entries(w), jobs(w)], [[], []]);
  });

  it("takes only whole minutes from a pass that runs on the host", async () => {
    const { w, key, pass } = await setup();
    for (const minutes of [0, 1.5, "5", undefined]) {
      assert.equal((await setLimit(w, key, pass, minutes)).body.code, "JOB_INVALID");
    }
    await stage(w, 5);
    assert.equal((await setLimit(w, key, stageId, 5)).body.code, "JOB_INVALID");
    const other = await checkIn(w, "desk");
    assert.equal((await setLimit(w, other, pass, 5)).body.code, "JOB_NOT_YOURS");
    assert.deepEqual(entries(w), []);
  });
});

describe("the limit of a stage job", () => {
  for (const [name, trigger] of [
    ["a webhook", (w: Worker) => event(w)],
    ["a wake", (w: Worker, key: string) => wakeLine(w, key)],
    ["a host's hello", (w: Worker, key: string) => connect(w, key)],
    ["another job's end", (w: Worker, key: string) =>
      done(w, key, "1f8b6a52-3c1d-4e7f-9a2b-5c6d7e8f9a0b")],
  ] as const) {
    it(`stops it at ${name} after the limit, and tells the pass`, async () => {
      const { w, key, socket, pass } = await setup();
      await done(w, key, pass, "success");
      await stage(w, 15);
      later(w, 15);
      await trigger(w, key);
      assert.ok(records(w).some(({ result }) => result === "JOB_TIMED_OUT"));
      assert.deepEqual(values(w, "stop:"), [stageId]);
      const sockets = w.state.accepted.map((item) => item.socket);
      assert.ok([socket, ...sockets].some((s) => stops(s).includes(stageId)));
      const [queued] = jobs(w);
      assert.equal(queued.reason, `timed-out:test:bbbbbbb:${stageId}`);
      assert.ok(queued.reason.length <= 64);
    });
  }

  it("leaves a job within its limit, without one, or being reported", async () => {
    const { w, key, pass } = await setup();
    await done(w, key, pass, "success");
    await stage(w, 15);
    later(w, 14);
    await event(w);
    assert.deepEqual(records(w).map(({ result }) => result), ["success"]);
    later(w, 2);
    await done(w, key, stageId, "success");
    assert.ok(records(w).every(({ result }) => result === "success"));
    await stage(w);
    later(w, 60);
    await event(w);
    assert.ok(jobs(w).some((job) => job.id === stageId));
  });
});

describe("the limit after a pass found no installation", () => {
  const setters = [["an earlier pass", false], ["itself", true]] as const;
  for (const [name, ownEntry] of setters) {
    it(`forgets an entry set by ${name} and queues nothing later`, async () => {
      const { w, key, pass } = await setup();
      await setLimit(w, key, pass, 15);
      let last = pass;
      if (!ownEntry) {
        await done(w, key, pass, "success");
        last = (await wakeLine(w, key)).body.id as string;
      }
      await done(w, key, last, "APP_NOT_INSTALLED");
      assert.deepEqual(entries(w), []);
      later(w, 16);
      await event(w);
      assert.deepEqual(jobs(w), []);
    });
  }
});
