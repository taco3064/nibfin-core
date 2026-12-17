import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import {
  addJob,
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
import { type Job, type JobRecord, mergeTarget, type Wake } from "./queue.ts";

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

const routes = {
  ...settingRoutes(),
  "GET /user": { status: 200, body: { id: ownerId, login: "ann" } },
};

const [older, target, newer] = ["a", "b", "c"].map((letter) => letter.repeat(40));

type Stage = NonNullable<Job["verifyStage"]>["stage"];

const values = <T>(w: Worker, prefix: string) =>
  [...w.state.storage.data.entries()]
    .filter(([key]) => key.startsWith(prefix))
    .map(([, value]) => value as T);

const jobs = (w: Worker) => values<Job>(w, "job:").sort((a, b) => a.seq - b.seq);
const notices = (w: Worker) => values<string>(w, "stop:");
const records = (w: Worker) =>
  values<JobRecord | { records: JobRecord[] }>(w, "rec:")
    .flatMap((value) => ("records" in value ? value.records : [value]));

const stops = (socket: FakeSocket) =>
  socket.messages().flatMap(({ type, id }) => (type === "stop" ? [id] : []));

/** A push to `ref` of `repo` that leaves it at `after`. */
const push = (w: Worker, after: string, ref = "main", repo = "acme/app") =>
  webhook(w, "push", {
    ref: `refs/heads/${ref}`,
    after,
    repository: { full_name: repo, default_branch: "main" },
  });

/** A started job that runs `stage` of `target` on host `laptop`, as stored. */
async function started(
  w: Worker,
  stage?: Stage,
  id = "0f8b6a52-3c1d-4e7f-9a2b-5c6d7e8f9a0b",
  seq = 1,
): Promise<Job> {
  const job: Job = {
    id,
    seq,
    queuedAt: 0,
    repo: "acme/app",
    subject: { verify: true },
    stage: "verify",
    writers: [],
    unconditional: true,
    host: `${ownerId}:laptop`,
    startedAt: 5,
    ...(stage === undefined ? {} : { verifyStage: { stage, target } }),
  };
  await w.storage.put(`job:${id}`, job);
  await w.storage.put("meta:seq", seq);
  return job;
}

async function setup(stage?: Stage) {
  const w = fakeWorker({ routes });
  await registerRepo(w);
  const key = await checkIn(w);
  const socket = await connect(w, key);
  const job = await started(w, stage);
  return { w, key, socket, job };
}

const wakeLine = (w: Worker, key: string) =>
  addJob(w, key, { repo: "acme/app", stage: "verify" });

describe("a default branch push during a verification stage on a host", () => {
  for (const stage of ["test", "e2e"] as const) {
    it(`stops ${stage}, keeps its record and queues a pass`, async () => {
      const { w, socket, job } = await setup(stage);
      await push(w, newer);
      assert.deepEqual(stops(socket), [job.id]);
      assert.deepEqual(notices(w), [job.id]);
      assert.deepEqual(records(w).map(({ result, host }) => [result, host]),
        [["JOB_STOPPED", "laptop"]]);
      const pass = jobs(w).find((item) => item.stage === "verify")!;
      assert.equal(pass.verifyStage, undefined);
      assert.deepEqual(pass.subject, { verify: true });
      assert.ok(jobs(w).every((item) => item.id !== job.id));
      // The pass starts at once, as nothing of the line runs any more.
      assert.ok(jobIds(socket).includes(pass.id));
      assert.ok(logs.some((line) => line.includes("JOB_STOPPED")));
    });
  }

  it("queues the pass first in line when no arrival order is stored", async () => {
    const { w } = await setup("test");
    await w.storage.delete("meta:seq");
    await push(w, newer);
    assert.equal(jobs(w).find((job) => job.stage === "verify")!.seq, 1);
  });

  it("merges the pass into a queued one", async () => {
    const { w, key } = await setup("test");
    const queued = (await wakeLine(w, key)).body.id as string;
    await push(w, newer);
    const verify = () => jobs(w).filter((job) => job.stage === "verify");
    assert.deepEqual(verify().map((job) => job.id), [queued]);
    assert.ok(logs.some((line) => line.includes("JOB_MERGED")));
  });

  it("takes the wake that follows the push into the queued pass", async () => {
    const w = fakeWorker({ routes });
    await registerRepo(w);
    const key = await checkIn(w);
    await started(w, "test");
    // With no host connected the pass stays queued.
    await push(w, newer);
    const [pass] = jobs(w).filter((job) => job.stage === "verify");
    const { body } = await wakeLine(w, key);
    assert.deepEqual(body, { state: "merged", id: pass.id });
  });

  it("queues one pass for two jobs stopped by one push", async () => {
    const { w, socket, job } = await setup("test");
    const second = await started(w, "e2e", "1f8b6a52-3c1d-4e7f-9a2b-5c6d7e8f9a0b", 2);
    await push(w, newer);
    assert.deepEqual(stops(socket).sort(), [job.id, second.id]);
    assert.equal(jobs(w).filter((item) => item.stage === "verify").length, 1);
    assert.equal(records(w).length, 2);
  });

  it("still queues a pass when an older push arrives late", async () => {
    const { w, socket, job } = await setup("test");
    await push(w, target);
    assert.deepEqual(stops(socket), []);
    await push(w, older);
    assert.deepEqual(stops(socket), [job.id]);
    assert.equal(jobs(w).filter((item) => item.stage === "verify").length, 1);
  });

  for (const [name, stage, after, ref, repo] of [
    ["a deployment", "deploy", newer, "main", "acme/app"],
    ["the pushed commit itself", "test", target, "main", "acme/app"],
    ["a pass over the line", undefined, newer, "main", "acme/app"],
    ["another branch", "test", newer, "feature", "acme/app"],
    ["another repository", "test", newer, "main", "acme/other"],
    ["an unregistered repository", "test", newer, "main", "other/app"],
  ] as const) {
    it(`stops nothing for ${name}`, async () => {
      const { w, socket, job } = await setup(stage);
      if (repo === "acme/other") {
        await registerRepo(w, repo);
      }
      await push(w, after, ref, repo);
      assert.deepEqual([stops(socket), notices(w), records(w)], [[], [], []]);
      assert.deepEqual(jobs(w).filter((item) => item.stage === "verify"), [job]);
    });
  }

  it("sends the stop again on hello until the host reports it done", async () => {
    const { w, key, job } = await setup("e2e");
    await push(w, newer);
    const again = await connect(w, key);
    assert.deepEqual(stops(again), [job.id]);
    await done(w, key, job.id, "JOB_STOPPED");
    assert.deepEqual(notices(w), []);
    assert.deepEqual(stops(await connect(w, key)), []);
  });
});

describe("merging verification wakes", () => {
  const wake: Wake = {
    repo: "acme/app",
    subject: { verify: true },
    stage: "verify",
    writers: [],
    unconditional: true,
  };
  const hostWake: Wake = { ...wake, verifyStage: { stage: "test", target } };
  const queued = (from: Wake): Job => ({ ...from, id: "queued", seq: 1, queuedAt: 0 });

  it("keeps a pass and a stage on a host apart", () => {
    assert.equal(mergeTarget([queued(hostWake)], wake), undefined);
    assert.equal(mergeTarget([queued(wake)], hostWake), undefined);
    assert.equal(mergeTarget([queued(hostWake)], hostWake)?.id, "queued");
  });
});
