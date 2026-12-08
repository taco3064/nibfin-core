import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { aliveLimitMs } from "./alive.ts";
import {
  addJob,
  call,
  checkIn,
  connect,
  ghToken,
  issuePayload,
  jobIds,
  knownLimit,
  registerRepo,
  type Worker,
  webhook,
} from "./drive-worker.test.ts";
import {
  fakeWorker,
  orgConfig,
  ownerId,
  type Reply,
  userConfig,
} from "./fake-worker.test.ts";
import { checkIn as register } from "./hosts.ts";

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
const role = (value: string): Reply =>
  ({ status: 200, body: { state: "active", role: value } });
const membership = "GET /user/memberships/orgs/acme";

const userWorker = (user: Reply | Reply[] = owner) =>
  fakeWorker({ routes: { "GET /user": user }, config: userConfig });
const orgWorker = (value = "admin") =>
  fakeWorker({
    routes: { "GET /user": owner, [membership]: role(value) },
    config: orgConfig,
  });

async function newCode(w: Worker): Promise<string> {
  const answer = await call(w, "/hosts/codes", { method: "POST", token: ghToken });
  assert.equal(answer.status, 201, JSON.stringify(answer.body));
  return answer.body.code as string;
}

const byCode = (w: Worker, code: string, name = "hosted") =>
  call(w, "/hosts", { method: "POST", json: { name, code } });

async function hostedKey(w: Worker, name = "hosted"): Promise<string> {
  const answer = await byCode(w, await newCode(w), name);
  assert.equal(answer.status, 201, JSON.stringify(answer.body));
  return answer.body.key as string;
}

const agent = (issue: number, assignee: number | null = ownerId) =>
  ({ repo: "acme/app", issue, stage: "shape", assignee });

const listHosts = async (w: Worker) =>
  (await call(w, "/hosts", { token: ghToken })).body.hosts as Array<
    Record<string, unknown>
  >;

const revoke = (w: Worker, path: string) =>
  call(w, `/hosts/${path}`, { method: "DELETE", token: ghToken });

const waiting = async (w: Worker, key: string) =>
  ((await call(w, "/status", { token: key })).body.jobs as Array<
    Record<string, unknown>
  >).map((job) => job.waiting);

describe("worker registration codes", () => {
  it("lets the owner and an organization admin create a code", async () => {
    for (const w of [userWorker(), orgWorker()]) {
      const answer = await call(w, "/hosts/codes", { method: "POST", token: ghToken });
      assert.equal(answer.status, 201);
      assert.match(answer.body.code as string, /^nibfinreg_[A-Za-z0-9_-]{43}$/);
      const expires = new Date(w.deps.clock.now + 3_600_000).toISOString();
      assert.equal(answer.body.expires_at, expires);
      const stored = JSON.stringify([...w.state.storage.data]);
      assert.ok(!stored.includes(answer.body.code as string));
      assert.ok(!logs.join("").includes(answer.body.code as string));
    }
  });

  it("refuses every owner endpoint to anyone else", async () => {
    const other = userWorker({ status: 200, body: { id: 5, login: "bob" } });
    const member = orgWorker("member");
    for (const [w, code] of [[other, "NOT_OWNER"], [member, "NOT_ADMIN"]] as const) {
      const answers = [
        await call(w, "/hosts/codes", { method: "POST", token: ghToken }),
        await call(w, "/hosts", { token: ghToken }),
        await revoke(w, `${ownerId}/laptop`),
      ];
      for (const answer of answers) {
        assert.equal(answer.status, 403);
        assert.equal(answer.body.code, code);
      }
      assert.equal(w.state.storage.data.size, 0);
    }
    const none = await call(userWorker(), "/hosts/codes", { method: "POST" });
    assert.equal(none.body.code, "GH_TOKEN_MISSING");
  });

  it("registers one host with a code and no gh token", async () => {
    const w = userWorker();
    const code = await newCode(w);
    const calls = w.deps.calls.length;
    const answer = await byCode(w, code);
    assert.equal(answer.status, 201);
    assert.equal(answer.body.host, "hosted");
    assert.match(answer.body.key as string, /^nibfin_/);
    assert.equal(w.deps.calls.length, calls);
    const again = await byCode(w, code, "second");
    assert.equal(again.status, 401);
    assert.equal(again.body.code, "HOST_CODE_INVALID");
    assert.equal((await listHosts(w)).length, 1);
    assert.ok(!logs.join("").includes(code));
    assert.ok(!logs.join("").includes(answer.body.key as string));
  });

  it("refuses an expired code, an unknown code and a bad name", async () => {
    const w = userWorker();
    const code = await newCode(w);
    const bad = await byCode(w, code, "no/slash");
    assert.equal(bad.body.code, "HOST_NAME_INVALID");
    w.deps.clock.now += 3_600_000;
    assert.equal((await byCode(w, code)).body.code, "HOST_CODE_INVALID");
    assert.equal((await byCode(w, "nibfinreg_x")).body.code, "HOST_CODE_INVALID");
    assert.equal(w.state.storage.data.size, 0);
  });

  it("removes expired codes when a code is created", async () => {
    const w = userWorker();
    await newCode(w);
    w.deps.clock.now += 1_000;
    await newCode(w);
    w.deps.clock.now += 3_599_000;
    await newCode(w);
    const codes = [...w.state.storage.data.keys()].filter((key) =>
      key.startsWith("code:"));
    assert.equal(codes.length, 2);
  });

  it("keeps the host and the code when the name is taken", async () => {
    const w = userWorker();
    const key = await checkIn(w);
    const socket = await connect(w, key);
    const code = await newCode(w);
    const taken = await byCode(w, code, "laptop");
    assert.equal(taken.status, 409);
    assert.equal(taken.body.code, "HOST_NAME_TAKEN");
    assert.equal(socket.closed, undefined);
    assert.equal((await call(w, "/status", { token: key })).status, 200);
    assert.equal((await byCode(w, code)).status, 201);
    await assert.rejects(
      register(w.state.storage, { id: ownerId, login: "ann" }, "laptop", 0, {
        code: true,
      }),
      { code: "HOST_NAME_TAKEN" },
    );
    assert.equal((await call(w, "/status", { token: key })).status, 200);
  });

  it("takes no name that a job of a removed host still points at", async () => {
    const w = userWorker();
    w.state.storage.data.set("job:left", { id: "left", host: `${ownerId}:hosted` });
    const answer = await byCode(w, await newCode(w));
    assert.equal(answer.body.code, "HOST_NAME_TAKEN");
  });

  it("makes the creator's gh registration of that name an ordinary host", async () => {
    const w = userWorker();
    await registerRepo(w);
    const old = await hostedKey(w);
    const socket = await connect(w, old);
    const key = await checkIn(w, "hosted");
    assert.equal(socket.closed?.reason, "HOST_KEY_REPLACED");
    const refused = await call(w, "/hosts/self", { method: "DELETE", token: old });
    assert.equal(refused.body.code, "HOST_KEY_INVALID");
    const own = await connect(w, key);
    await addJob(w, key, agent(1));
    assert.equal(jobIds(own).length, 1);
    assert.equal((await listHosts(w))[0].code, false);
  });
});

describe("worker hosts registered with a code", () => {
  async function setup() {
    const w = userWorker();
    await registerRepo(w);
    knownLimit(w);
    // An ordinary host that never connects: its key wakes Issues and reads `/status`.
    const key = await checkIn(w);
    return { w, key, hosted: await hostedKey(w) };
  }

  it("gets no job, whoever the Assignee is", async () => {
    const { w, key, hosted } = await setup();
    const socket = await connect(w, hosted, { claude: 4 });
    await addJob(w, key, agent(1));
    await addJob(w, key, { ...agent(2, null), stage: "route" });
    await addJob(w, key, { repo: "acme/app", issue: 3, stage: "finish" });
    await webhook(w, "issues", issuePayload(4));
    assert.deepEqual(jobIds(socket), []);
    assert.deepEqual(await waiting(w, key), Array(4).fill("NO_HOST"));
    const own = await connect(w, key, { claude: 4 });
    assert.equal(jobIds(own).length, 4);
    assert.deepEqual(jobIds(socket), []);
  });

  it("stays without jobs and uncounted slots after a drop or a close", async () => {
    const { w, key, hosted } = await setup();
    const hello = JSON.stringify({ type: "hello", slots: { claude: 1 }, alive: true });
    const silent = await connect(w, hosted, { claude: 1 }, { alive: true });
    await addJob(w, key, agent(1));
    w.deps.clock.now += aliveLimitMs + 1;
    assert.deepEqual((await call(w, "/live")).body.hosts, { online: 0, total: 2 });
    assert.equal(silent.closed?.reason, "HOST_SILENT");
    await w.service.message(silent, hello);
    const closed = await connect(w, hosted);
    await w.service.closed(closed);
    await w.service.message(closed, hello);
    const live = (await call(w, "/live")).body;
    assert.deepEqual(live.hosts, { online: 1, total: 2 });
    assert.deepEqual(live.slots, {});
    assert.deepEqual(jobIds(silent), []);
    assert.deepEqual(jobIds(closed), []);
    assert.deepEqual(await waiting(w, key), ["NO_HOST"]);
  });

  it("leaves its slots out of the totals", async () => {
    const { w, key, hosted } = await setup();
    await connect(w, hosted, { claude: 4, codex: 2 });
    await connect(w, key, { claude: 1 });
    const slots = { claude: { total: 1, busy: 0 } };
    assert.deepEqual((await call(w, "/live")).body.slots, slots);
    assert.deepEqual((await call(w, "/status", { token: key })).body.slots, slots);
  });

  it("makes nobody an accepted Assignee in an organization", async () => {
    const w = orgWorker();
    await registerRepo(w);
    await hostedKey(w);
    const ignored = await webhook(w, "issues", issuePayload(1, {
      assignees: [{ id: ownerId, login: "ann" }],
    }));
    assert.equal(ignored.body.code, "ASSIGNEE_NOT_SERVED");
    await checkIn(w);
    const queued = await webhook(w, "issues", issuePayload(1, {
      assignees: [{ id: ownerId, login: "ann" }],
    }));
    assert.equal(queued.body.state, "queued");
  });

  it("reaches only its own connection and revoke", async () => {
    const { w, hosted } = await setup();
    const id = "00000000-0000-0000-0000-000000000000";
    const answers = [
      await addJob(w, hosted, agent(1)),
      await call(w, "/status", { token: hosted }),
      await call(w, `/jobs/${id}/token`, { method: "POST", token: hosted }),
      await call(w, `/jobs/${id}/done`, { method: "POST", token: hosted }),
    ];
    for (const answer of answers) {
      assert.equal(answer.status, 403);
      assert.equal(answer.body.code, "HOST_NOT_ALLOWED");
    }
    assert.equal((await call(w, "/jobs/x", { token: hosted })).status, 404);
    await connect(w, hosted);
    const gone = await call(w, "/hosts/self", { method: "DELETE", token: hosted });
    assert.deepEqual(gone.body, { state: "revoked" });
  });
});

describe("worker owner host list and revoke", () => {
  it("lists every host with how it was registered and whether it is online", async () => {
    const w = userWorker();
    const key = await checkIn(w);
    await hostedKey(w);
    await connect(w, key);
    const created_at = new Date(w.deps.clock.now).toISOString();
    const both = { user_id: ownerId, login: "ann", created_at };
    assert.deepEqual(await listHosts(w), [
      { ...both, name: "hosted", code: true, online: false },
      { ...both, name: "laptop", code: false, online: true },
    ]);
  });

  it("revokes one host as the host itself would", async () => {
    const w = userWorker();
    await registerRepo(w);
    knownLimit(w);
    const key = await checkIn(w);
    const other = await checkIn(w, "desktop");
    const socket = await connect(w, key);
    await addJob(w, other, agent(1));
    assert.equal(jobIds(socket).length, 1);
    const next = await connect(w, other);
    const answer = await revoke(w, `${ownerId}/laptop`);
    assert.deepEqual(answer.body, { state: "revoked" });
    assert.equal(socket.closed?.reason, "HOST_KEY_INVALID");
    assert.deepEqual(jobIds(next), jobIds(socket));
    const refused = await call(w, "/status", { token: key });
    assert.equal(refused.body.code, "HOST_KEY_INVALID");
    const again = await revoke(w, `${ownerId}/laptop`);
    assert.equal(again.status, 404);
    assert.equal(again.body.code, "HOST_NOT_FOUND");
    const invalid = await revoke(w, `${ownerId}/.hidden`);
    assert.equal(invalid.body.code, "HOST_NAME_INVALID");
  });
});
