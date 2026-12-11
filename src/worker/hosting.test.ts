// A hosting operator's host serves a Worker it does not own: registered with a code,
// or saying `verifyOnly`, it takes the verification stages and nothing else.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import {
  addJob,
  call,
  checkIn,
  connect,
  counts,
  done,
  userToken,
  jobIds,
  knownLimit,
  registerRepo,
  settingRoutes,
  type Worker,
} from "./drive-worker.test.ts";
import { fakeWorker, ownerId, appConfig } from "./fake-worker.test.ts";

let logMock: ReturnType<typeof mock.method>;

beforeEach(() => {
  logMock = mock.method(console, "log", () => undefined);
});

afterEach(() => {
  logMock.mock.restore();
});

const target = "b".repeat(40);
const mint = "POST /app/installations/42/access_tokens";

async function setup() {
  const w = fakeWorker({
    config: appConfig,
    routes: {
      ...settingRoutes(),
      "GET /user": { status: 200, body: { id: ownerId, login: "ann" } },
      "GET /users/nibfin-acme%5Bbot%5D": {
        status: 200,
        body: { id: 99, login: "nibfin-acme[bot]" },
      },
    },
  });
  await registerRepo(w);
  await knownLimit(w);
  // The owner's own host, which never connects: its key wakes and reads `/status`.
  const key = await checkIn(w);
  const code = (await call(w, "/hosts/codes", { method: "POST", token: userToken }))
    .body.code as string;
  const registered = await call(w, "/hosts", {
    method: "POST",
    json: { name: "hosted", code },
  });
  return { w, key, hosted: registered.body.key as string };
}

const stageWake = async (w: Worker, key: string) =>
  (await addJob(w, key, {
    repo: "acme/app",
    stage: "verify",
    verifyStage: { stage: "test", target },
  })).body.id as string;

const tokenOf = (w: Worker, key: string, id: string) =>
  call(w, `/jobs/${id}/token`, { method: "POST", token: key });

const hello = (verification: number, extra: object = {}) =>
  JSON.stringify({ type: "hello", slots: {}, verification, ...extra });

describe("a hosted host", () => {
  it("takes a stage, and no other job", async () => {
    const { w, key, hosted } = await setup();
    const socket = await connect(w, hosted, { claude: 4 }, { verification: 1 });
    await addJob(w, key, { repo: "acme/app", issue: 1, stage: "finish" });
    await addJob(w, key, { repo: "acme/app", stage: "verify" });
    assert.deepEqual(jobIds(socket), []);
    // A pass of the line waits ahead of its stage, so use a Worker without one.
    const clean = await setup();
    const stages = await connect(clean.w, clean.hosted, {}, { verification: 1 });
    const id = await stageWake(clean.w, clean.key);
    assert.deepEqual(jobIds(stages), [id]);
  });

  it("gets a token for its stage that is narrowed to it, and acks it", async () => {
    const { w, key, hosted } = await setup();
    await connect(w, hosted, {}, { verification: 1 });
    const id = await stageWake(w, key);
    const before = w.deps.calls.length;
    const answer = await tokenOf(w, hosted, id);
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    assert.equal(answer.body.token, "ghs_x");
    const calls = w.deps.calls.slice(before);
    const minted = calls.filter((c) => `${c.method} ${c.url}` === mint);
    assert.deepEqual(minted.map((c) => c.body), [{
      repositories: ["app"],
      permissions: { contents: "read", statuses: "write" },
    }]);
    assert.ok(!calls.some((c) => c.url === "/installation/repositories"));
    assert.deepEqual((await done(w, hosted, id, "success")).body, { state: "done" });
  });

  it("gets no token for any other job, and may not wake or read", async () => {
    const { w, key, hosted } = await setup();
    const own = await connect(w, key, { claude: 1 });
    await addJob(w, key, { repo: "acme/app", issue: 1, stage: "finish" });
    const [other] = jobIds(own) as string[];
    // Not its job, a job of its own that is no stage, and no job at all.
    const unknown = "00000000-0000-0000-0000-000000000000";
    const stored = w.state.storage.data.get(`job:${other}`) as object;
    for (const id of [other, unknown]) {
      assert.equal((await tokenOf(w, hosted, id)).body.code, "HOST_NOT_ALLOWED");
    }
    await w.storage.put(`job:${other}`, { ...stored, host: `${ownerId}:hosted` });
    assert.equal((await tokenOf(w, hosted, other)).body.code, "HOST_NOT_ALLOWED");
    await w.storage.put(`job:${other}`, stored);
    assert.equal((await done(w, hosted, other)).body.code, "JOB_NOT_YOURS");
    // An id the Worker does not know is the ack of a stop.
    assert.deepEqual((await done(w, hosted, unknown)).body, { state: "done" });
    for (const answer of [
      await addJob(w, hosted, { repo: "acme/app", stage: "verify" }),
      await call(w, "/status", { token: hosted }),
    ]) {
      assert.equal(answer.body.code, "HOST_NOT_ALLOWED");
    }
  });

  for (const [name, extra] of [
    ["registered with a code", {}],
    ["that says verifyOnly", { verifyOnly: true }],
  ] as const) {
    it(`counts the verification slots of a host ${name}`, async () => {
      const { w, key, hosted } = await setup();
      const owned = "verifyOnly" in extra;
      const socket = await connect(w, owned ? key : hosted, { claude: 4 },
        { verification: 2, ...extra });
      await addJob(w, key, { repo: "acme/app", issue: 1, stage: "finish" });
      assert.deepEqual(jobIds(socket), []);
      const id = await stageWake(w, key);
      assert.deepEqual(jobIds(socket), [id]);
      const counted = {
        slots: {},
        shared: { total: 0, busy: 0 },
        providers: {},
        verification: { total: 2, busy: 1 },
      };
      const shown = ({ slots, shared, providers, verification }: object & {
        slots?: unknown;
        shared?: unknown;
        providers?: unknown;
        verification?: unknown;
      }) => ({ slots, shared, providers, verification });
      assert.deepEqual(shown(await counts(w)), counted);
      const status = (await call(w, "/status", { token: key })).body;
      assert.deepEqual(shown(status), counted);
      const jobs = status.jobs as Array<{ state: string; host?: string }>;
      assert.deepEqual(jobs.filter((job) => job.state === "running").map((j) => j.host),
        [owned ? "laptop" : "hosted"]);
    });
  }
});

describe("hello again on an open socket", () => {
  it("takes verifyOnly only as true", async () => {
    const { w, key } = await setup();
    for (const verifyOnly of [false, 1, "true", null]) {
      const socket = await connect(w, key, {}, { verifyOnly });
      assert.deepEqual(socket.closed, { code: 1008, reason: "HOST_MESSAGE_INVALID" });
    }
    const socket = await connect(w, key, { claude: 1 }, { verifyOnly: true });
    await addJob(w, key, { repo: "acme/app", issue: 1, stage: "finish" });
    assert.deepEqual(jobIds(socket), []);
    // A later hello without it takes the host's other jobs again.
    await w.service.message(socket, hello(0));
    assert.equal(jobIds(socket).length, 1);
  });

  it("replays the started job, starts nothing twice and takes new counts", async () => {
    const { w, key, hosted } = await setup();
    const socket = await connect(w, hosted, {}, { verification: 1 });
    const id = await stageWake(w, key);
    const jobs = () => [...w.state.storage.data].filter(([k]) => k.startsWith("job:"));
    const before = structuredClone(jobs());
    await w.service.message(socket, hello(1));
    await w.state.idle();
    assert.deepEqual(jobIds(socket), [id, id]);
    assert.deepEqual(jobs(), before);
    assert.equal(socket.closed, undefined);
    await w.service.message(socket, hello(0));
    await w.state.idle();
    assert.deepEqual((await counts(w)).verification, { total: 0, busy: 1 });
  });
});
