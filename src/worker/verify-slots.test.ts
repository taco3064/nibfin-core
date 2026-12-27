import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import {
  addJob,
  call,
  checkIn,
  connect,
  counts,
  done,
  jobIds,
  registerRepo,
  settingRoutes,
  webhook,
  type Worker,
} from "./drive-worker.test.ts";
import { type FakeSocket, fakeWorker, ownerId } from "./fake-worker.test.ts";
import {
  decide,
  type HostView,
  type Job,
  type JobRecord,
  mergeTarget,
  takenBack,
  type Wake,
} from "./queue.ts";
import { declaredCounts } from "./host-messages.ts";
import { slotCounts } from "./slot-counts.ts";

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

const [target, newer] = ["b", "c"].map((letter) => letter.repeat(40));

const host = (id: string, userId: number, verification?: number): HostView =>
  ({ id, userId, ...declaredCounts([["claude", 1]], undefined), verification });

function job(seq: number, repo: string, extra: Partial<Job> = {}): Job {
  return {
    id: `j${seq}`,
    seq,
    queuedAt: 0,
    repo,
    subject: { verify: true },
    stage: "verify",
    writers: [],
    unconditional: true,
    verifyStage: { stage: "test", target },
    ...extra,
  };
}

/** Every host's user, as a registrant of each job's repository. */
const everyone = (jobs: readonly Job[], hosts: readonly HostView[]) =>
  ({
    users: new Map(jobs.map((item) => [item.repo.toLowerCase(),
      new Map(hosts.map(({ userId }) => [userId, undefined]))])),
    named: [],
  });

const outcomes = (jobs: Job[], hosts: HostView[]) =>
  decide(jobs, hosts, everyone(jobs, hosts)).map(({ start, waiting }) =>
    start === undefined ? waiting : [start.host, start.provider]);

describe("verification slots", () => {
  it("take stage jobs, never a provider slot, across repositories", () => {
    const agent = job(4, "acme/d", {
      stage: "shape",
      subject: { issue: 1 },
      verifyStage: undefined,
    });
    const jobs = [job(1, "acme/a"), job(2, "acme/b"), job(3, "acme/c"), agent];
    assert.deepEqual(outcomes(jobs, [host("h", 1, 2)]), [
      ["h", undefined], ["h", undefined], "NO_FREE_SLOT", ["h", "claude"],
    ]);
  });

  it("count the stage jobs a host already runs", () => {
    const running = job(1, "acme/a", { host: "h", startedAt: 1 });
    assert.deepEqual(outcomes([running, job(2, "acme/b")], [host("h", 1, 1)]),
      [undefined, "NO_FREE_SLOT"]);
  });

  it("run one job of a repository's line at a time", () => {
    const pass = job(2, "acme/a", { verifyStage: undefined });
    assert.deepEqual(outcomes([job(1, "acme/a"), pass], [host("h", 1, 2)]),
      [["h", undefined], "EARLIER_JOB"]);
  });

  it("belong to any member's host, whatever the job's Assignee or member", () => {
    const stage = job(1, "acme/a", { assignee: 7, member: 8 });
    assert.deepEqual(outcomes([stage], [host("h", 1, 1)]), [["h", undefined]]);
  });

  it("send a job taken back to another member's host", () => {
    const running = job(1, "acme/a", { host: "gone", startedAt: 1 });
    const returned = takenBack(running, "again", 5, []).job;
    assert.deepEqual(outcomes([returned], [host("other", 6, 1)]),
      [["other", undefined]]);
  });

  it("are on a hosted or verify-only host, and none on one that declares none", () => {
    for (const only of [{ hosted: true as const }, { verifyOnly: true as const }]) {
      const stages = { ...host("h", 1, 1), ...only };
      assert.deepEqual(outcomes([job(1, "acme/a")], [stages]), [["h", undefined]]);
      // It takes no other job: no agent job, no light job and no pass.
      const others = [
        job(1, "acme/a", { stage: "deliver", verifyStage: undefined }),
        job(2, "acme/b", { stage: "route", verifyStage: undefined }),
        job(3, "acme/c", { verifyStage: undefined }),
      ];
      assert.deepEqual(outcomes(others, [stages]), ["NO_HOST", "NO_HOST", "NO_HOST"]);
    }
    assert.deepEqual(outcomes([job(1, "acme/a")], [host("old", 1)]),
      ["NO_FREE_SLOT"]);
  });

  it("merge a wake only into the same stage of the same commit", () => {
    const queued = job(1, "acme/a");
    const wake = (stage: "test" | "e2e", at: string): Wake =>
      ({ ...queued, verifyStage: { stage, target: at } });
    assert.equal(mergeTarget([queued], wake("test", target)), queued);
    assert.equal(mergeTarget([queued], wake("e2e", target)), undefined);
    assert.equal(mergeTarget([queued], wake("test", newer)), undefined);
  });
});

const routes = {
  ...settingRoutes(),
  "GET /user": { status: 200, body: { id: ownerId, login: "ann" } },
};

async function setup(verification: unknown = 1) {
  const w = fakeWorker({ routes });
  await registerRepo(w);
  const key = await checkIn(w);
  const socket = await connect(w, key, { claude: 1 }, { verification });
  return { w, key, socket };
}

const values = <T>(w: Worker, prefix: string) =>
  [...w.state.storage.data.entries()]
    .filter(([key]) => key.startsWith(prefix))
    .map(([, value]) => value as T);
const jobs = (w: Worker) => values<Job>(w, "job:").sort((a, b) => a.seq - b.seq);
const records = (w: Worker) =>
  values<JobRecord | { records: JobRecord[] }>(w, "rec:")
    .flatMap((value) => ("records" in value ? value.records : [value]));

const stageWake = (w: Worker, key: string, at = target, stage = "test") =>
  addJob(w, key, {
    repo: "acme/app",
    stage: "verify",
    verifyStage: { stage, target: at },
  });

const sentStages = (socket: FakeSocket) =>
  socket.messages().flatMap(({ type, verifyStage }) =>
    type === "job" && verifyStage !== undefined ? [verifyStage] : []);

const push = (w: Worker, after: string) =>
  webhook(w, "push", {
    ref: "refs/heads/main",
    after,
    repository: { full_name: "acme/app", default_branch: "main" },
  });

describe("the Worker and verification stages", () => {
  it("sends a stage job with its stage and counts it apart", async () => {
    const { w, key, socket } = await setup(2);
    const { body } = await stageWake(w, key);
    assert.deepEqual(jobIds(socket), [body.id]);
    assert.deepEqual(sentStages(socket), [{ stage: "test", target }]);
    const live = (await counts(w));
    assert.deepEqual(live.verification, { total: 2, busy: 1 });
    assert.deepEqual(live.slots, { claude: { total: 1, busy: 0 } });
    const status = (await call(w, "/status", { token: key })).body;
    assert.deepEqual(status.verification, { total: 2, busy: 1 });
    assert.equal((status.hosts as Array<{ verification: number }>)[0].verification, 2);
    assert.deepEqual(status.jobs, [{
      repo: "acme/app",
      stage: "verify",
      state: "running",
      host: "laptop",
      online: true,
    }]);
  });

  it("gives a host of an earlier version no stage job", async () => {
    const w = fakeWorker({ routes });
    await registerRepo(w);
    const key = await checkIn(w);
    const socket = await connect(w, key);
    await stageWake(w, key);
    assert.deepEqual(jobIds(socket), []);
    assert.deepEqual((await counts(w)).verification, { total: 0, busy: 0 });
  });

  it("closes the socket of a hello with an invalid count", async () => {
    for (const verification of [-1, 65, 1.5, "1", null]) {
      const { socket } = await setup(verification);
      assert.deepEqual(socket.closed, { code: 1008, reason: "HOST_MESSAGE_INVALID" });
    }
  });

  it("refuses a stage that is invalid or on another wake", async () => {
    const { w, key } = await setup();
    const verifyStage = { stage: "test", target };
    for (const body of [
      { repo: "acme/app", stage: "verify", verifyStage: { stage: "deploy", target } },
      { repo: "acme/app", stage: "verify", verifyStage: null },
      { repo: "acme/app", stage: "route", issue: 1, verifyStage },
    ]) {
      const answer = await addJob(w, key, body);
      assert.equal(answer.body.code, "JOB_INVALID");
    }
    assert.deepEqual(jobs(w), []);
  });

  it("queues the line's pass when a stage job is done", async () => {
    const { w, key, socket } = await setup();
    const stage = (await stageWake(w, key)).body.id as string;
    await done(w, key, stage, "success");
    const [pass] = jobs(w);
    assert.equal(jobs(w).length, 1);
    assert.equal(pass.verifyStage, undefined);
    assert.deepEqual(pass.subject, { verify: true });
    assert.ok(jobIds(socket).includes(pass.id));
    assert.deepEqual(records(w).map(({ result }) => result), ["success"]);
    // A pass that is done queues nothing.
    await done(w, key, pass.id, "success");
    assert.deepEqual(jobs(w), []);
  });

  it("merges that pass into a queued one", async () => {
    const { w, key } = await setup();
    const stage = (await stageWake(w, key)).body.id as string;
    const waiting = (await addJob(w, key, { repo: "acme/app", stage: "verify" }))
      .body.id;
    await done(w, key, stage, "JOB_FAILED");
    assert.deepEqual(jobs(w).map(({ id }) => id), [waiting]);
  });

  it("drops queued stages of another commit on a push", async () => {
    const { w, key } = await setup(0);
    const old = (await stageWake(w, key)).body.id as string;
    const current = (await stageWake(w, key, newer, "e2e")).body.id as string;
    await push(w, newer);
    const left = jobs(w).filter((item) => item.stage === "verify");
    assert.deepEqual(left.map(({ id }) => id).includes(old), false);
    assert.deepEqual(left.map(({ verifyStage }) => verifyStage?.stage),
      ["e2e", undefined]);
    assert.equal(left[0].id, current);
    assert.deepEqual(records(w), []);
    assert.deepEqual(values(w, "stop:"), []);
    assert.ok(logs.some((line) => line.includes("JOB_DROPPED")));
  });
});

describe("the counted verification slots", () => {
  it("count none for a host that declares none", () => {
    const hosts = [host("old", 1), host("new", 1, 2)];
    assert.deepEqual(slotCounts([], hosts).verification, { total: 2, busy: 0 });
  });
});
