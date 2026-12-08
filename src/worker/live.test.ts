// `GET /live`, which needs no credential: counts only unless the Worker's owner opted
// in, and then also the repository, Issue, title and stage of each busy slot.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import {
  addJob,
  call,
  checkIn,
  connect,
  done,
  ghToken,
  issuePayload,
  jobIds,
  registerRepo,
  webhook,
  type Worker,
} from "./drive-worker.test.ts";
import {
  fakeWorker,
  ownerId,
  type Reply,
  userConfig,
} from "./fake-worker.test.ts";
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

const owner: Reply = { status: 200, body: { id: ownerId, login: "ann" } };
const counted = ["build", "hosts", "slots", "verification", "queued", "running"];

function worker(liveDetails = true) {
  return fakeWorker({
    routes: { "GET /user": owner },
    config: { ...userConfig, liveDetails },
  });
}

/** The same Worker, storage included, redeployed with the details turned on or off. */
function redeployed(w: Worker, liveDetails: boolean): Worker {
  const config = { ...userConfig, liveDetails };
  const service = new Service(w.state, config, w.deps, w.sockets, null);
  return { ...w, service };
}

/** An `issues` delivery about Issue `number` that wakes nothing, as a rename does. */
function edited(number: number, issue: Record<string, unknown> = {}, action = "edited") {
  const payload = issuePayload(number, { state: "open", title: "Fix it", ...issue });
  return { ...payload, action };
}

const agent = (issue: number, stage = "shape", repo = "acme/app") =>
  ({ repo, issue, stage, assignee: ownerId });

const titles = (w: Worker) =>
  [...w.state.storage.data.keys()].filter((key) => key.startsWith("title:"));

const live = async (w: Worker) => (await call(w, "/live")).body;

const entries = async (w: Worker) =>
  (await live(w)).jobs as Array<Record<string, unknown>>;

async function ready(slots: Record<string, number> = { claude: 2 }) {
  const w = worker();
  await registerRepo(w);
  const key = await checkIn(w);
  const socket = await connect(w, key, slots);
  return { w, key, socket };
}

describe("live details", () => {
  it("answers counts only without the opt-in, even with a kept title", async () => {
    const { w, key } = await ready();
    await webhook(w, "issues", edited(2));
    await addJob(w, key, agent(2));
    assert.deepEqual(titles(w), ["title:acme/app#2"]);
    const off = redeployed(w, false);
    const answer = await live(off);
    assert.deepEqual(Object.keys(answer), counted);
    assert.deepEqual(answer.slots, { claude: { total: 2, busy: 1 } });
    assert.doesNotMatch(JSON.stringify(answer), /acme|Fix it|shape|laptop/);
  });

  it("lists each busy slot, in arrival order, without naming a host or job", async () => {
    const { w, key, socket } = await ready({ claude: 1, codex: 1 });
    assert.deepEqual(await entries(w), []);
    await webhook(w, "issues", edited(2));
    await addJob(w, key, agent(2));
    await addJob(w, key, agent(3, "deliver"));
    await addJob(w, key, agent(4, "review"));
    await addJob(w, key, { repo: "acme/app", issue: 5, stage: "finish" });
    const answer = await live(w);
    assert.deepEqual(Object.keys(answer), [...counted, "jobs"]);
    assert.deepEqual(answer.jobs, [
      { provider: "claude", repo: "acme/app", issue: 2, title: "Fix it", stage: "shape" },
      { provider: "codex", repo: "acme/app", issue: 3, stage: "deliver" },
    ]);
    // The queued review and the running finish job take no slot.
    assert.deepEqual(answer.slots, {
      claude: { total: 1, busy: 1 },
      codex: { total: 1, busy: 1 },
    });
    assert.equal(answer.queued, 1);
    assert.equal(answer.running, 3);
    const text = JSON.stringify(answer);
    const hostIds = w.state.accepted.flatMap(({ tags }) => tags);
    for (const secret of ["laptop", ...hostIds, ...jobIds(socket) as string[]]) {
      assert.ok(!text.includes(secret));
    }
    // The list of every job, with its host and reason, is only in `/status`.
    assert.doesNotMatch(text, /"(host|state|waiting|sha)":/);
  });

  it("orders entries by arrival, not by how jobs are stored", async () => {
    const { w, key } = await ready({ claude: 8 });
    const issues = [8, 7, 6, 5, 4, 3, 2, 1];
    for (const issue of issues) {
      await addJob(w, key, agent(issue));
    }
    assert.deepEqual((await entries(w)).map(({ issue }) => issue), issues);
  });

  it("keeps a job of a provider the host no longer declares", async () => {
    const { w, key, socket } = await ready();
    await addJob(w, key, agent(2));
    const hello = { type: "hello", slots: { codex: 1 } };
    await w.service.message(socket, JSON.stringify(hello));
    assert.deepEqual((await entries(w)).map(({ provider }) => provider), ["claude"]);
  });

  it("leaves out the jobs of a disconnected, silent or revoked host", async () => {
    const gone = await ready();
    await addJob(gone.w, gone.key, agent(2));
    gone.socket.closed = { code: 1006 };
    assert.deepEqual(await entries(gone.w), []);

    const silent = await ready();
    await connect(silent.w, silent.key, { claude: 1 }, { alive: true });
    await addJob(silent.w, silent.key, agent(2));
    assert.equal((await entries(silent.w)).length, 1);
    silent.w.deps.clock.now += 101_000;
    assert.deepEqual(await entries(silent.w), []);

    const revoked = await ready();
    await addJob(revoked.w, revoked.key, agent(2));
    await call(revoked.w, "/hosts/self", { method: "DELETE", token: revoked.key });
    assert.deepEqual(await entries(revoked.w), []);
  });

  it("never calls GitHub for the answer", async () => {
    const { w, key } = await ready();
    await addJob(w, key, agent(2));
    const before = w.deps.calls.length;
    for (let i = 0; i < 3; i += 1) {
      await live(w);
    }
    assert.equal(w.deps.calls.length, before);
  });
});

describe("live titles", () => {
  it("follows a rename, whose delivery wakes nothing, and logs no title", async () => {
    const { w, key } = await ready();
    await addJob(w, key, agent(2, "shape", "Acme/App"));
    const first = await webhook(w, "issues", edited(2));
    assert.deepEqual(first.body, { state: "ignored", code: "EVENT_IGNORED" });
    assert.equal((await entries(w))[0].title, "Fix it");
    await webhook(w, "issues", edited(2, { title: "Fix it all" }));
    assert.deepEqual(await entries(w), [
      { provider: "claude", repo: "Acme/App", issue: 2, title: "Fix it all",
        stage: "shape" },
    ]);
    assert.ok(!logs.some((line) => line.includes("Fix it")));
  });

  it("takes the title of a delivery that also wakes the Issue", async () => {
    const w = worker();
    await registerRepo(w);
    const woken = await webhook(w, "issues", edited(2, {}, "labeled"));
    assert.equal(woken.body.state, "queued");
    assert.deepEqual(titles(w), ["title:acme/app#2"]);
  });

  it("removes the title of a closed, deleted or transferred Issue", async () => {
    for (const [action, state] of [
      ["closed", "closed"],
      ["deleted", "open"],
      ["transferred", "open"],
    ]) {
      const { w, key } = await ready();
      await webhook(w, "issues", edited(2));
      await addJob(w, key, agent(2));
      await webhook(w, "issues", edited(2, { state }, action));
      assert.deepEqual(titles(w), []);
      assert.deepEqual(await entries(w), [
        { provider: "claude", repo: "acme/app", issue: 2, stage: "shape" },
      ]);
    }
  });

  it("keeps none while off, so no older title shows when on again", async () => {
    const w = worker();
    await registerRepo(w);
    await webhook(w, "issues", edited(2));
    const off = redeployed(w, false);
    await webhook(off, "issues", edited(2, { title: "Renamed" }));
    await webhook(off, "issues", edited(3));
    assert.deepEqual(titles(w), []);
  });

  it("keeps none of an unregistered repository and removes one on removal", async () => {
    const w = worker();
    await webhook(w, "issues", edited(2));
    assert.deepEqual(titles(w), []);
    await registerRepo(w);
    await registerRepo(w, "acme/app2");
    const other = { repository: { full_name: "acme/app2" } };
    await webhook(w, "issues", edited(2));
    await webhook(w, "issues", edited(3));
    await webhook(w, "issues", { ...edited(2), ...other });
    await call(w, "/repos/Acme/App", { method: "DELETE", token: ghToken });
    assert.deepEqual(titles(w), ["title:acme/app2#2"]);
  });

  it("answers a delivery without a usable title as before", async () => {
    const w = worker();
    await registerRepo(w);
    const woken = await webhook(w, "issues", issuePayload(2, { title: 7 }));
    assert.equal(woken.status, 202);
    const empty = await webhook(w, "issues", null);
    assert.equal(empty.body.code, "WEBHOOK_PAYLOAD_INVALID");
    assert.deepEqual(titles(w), []);
  });

  it("drops a finished job's entry", async () => {
    const { w, key, socket } = await ready();
    await addJob(w, key, agent(2));
    await done(w, key, jobIds(socket)[0] as string);
    assert.deepEqual(await entries(w), []);
  });
});
