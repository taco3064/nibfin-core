// One creator, `ann`, with a station limited to `acme/a`, one limited to `acme/b` and
// stations without a list: who gets which job, token and Proposal.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import {
  addJob,
  call,
  checkIn,
  connect,
  done,
  jobIds,
  knownLimit,
  registerRepo,
  settingRoutes,
  userToken,
  webhook,
  type Worker,
} from "./drive-worker.test.ts";
import {
  appConfig,
  type FakeSocket,
  fakeWorker,
  ownerId,
  type Reply,
} from "./fake-worker.test.ts";
import { checkIn as storeHost } from "./hosts.ts";
import { jobKey } from "./keys.ts";
import { applyEdits, createProject, type ProposalContext } from "./proposal/index.ts";
import { fakeProjects } from "./proposal/fake-project.test.ts";
import { type Job, stages, type Stage } from "./queue.ts";
import { register, unregister } from "./registry.ts";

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

const bob = { id: 200, login: "bob" };
const ids: Record<string, number> = { "acme/a": 1, "acme/b": 2, "acme/c": 3 };
const target = "b".repeat(40);
const mintPath = "/app/installations/42/access_tokens";

const repository = (name: string, id: number): Reply => ({
  status: 200,
  body: { id, full_name: name, permissions: { push: true } },
});

const listing = (names: Record<string, number>): Reply => ({
  status: 200,
  body: {
    total_count: Object.keys(names).length,
    repositories: Object.entries(names).map(([full, id]) =>
      ({ id, name: full.split("/")[1], full_name: full })),
  },
});

/** A Worker whose user `ann` registered `acme/a`, `acme/b` and `acme/c`. */
async function world(installed: Record<string, number> = ids) {
  const names = Object.keys(ids);
  const w = fakeWorker({
    config: appConfig,
    routes: {
      ...Object.fromEntries(
        names.flatMap((name) => Object.entries(settingRoutes(name)))),
      ...Object.fromEntries(
        names.map((name) => [`GET /repos/${name}`, repository(name, ids[name])])),
      "GET /repos/acme/renamed": repository("acme/renamed", 1),
      "GET /repos/acme/renamed/installation": {
        status: 200,
        body: { id: 42, app_slug: "nibfin-acme" },
      },
      "GET /installation/repositories": listing(installed),
      "GET /user": { status: 200, body: { id: ownerId, login: "ann" } },
      "GET /users/nibfin-acme%5Bbot%5D": {
        status: 200,
        body: { id: 99, login: "nibfin-acme[bot]" },
      },
    },
  });
  for (const name of names) {
    await registerRepo(w, name);
    await knownLimit(w, 60, name);
  }
  // The creator's own station, which connects only where a test says so.
  const own = await checkIn(w);
  return { w, own };
}

const newCode = (w: Worker, repos?: unknown) =>
  call(w, "/hosts/codes", {
    method: "POST",
    token: userToken,
    ...(repos === undefined ? {} : { json: { repos } }),
  });

/** The key of a new station of a code naming `repos`. */
async function station(w: Worker, name: string, repos?: string[]): Promise<string> {
  const code = (await newCode(w, repos)).body.code as string;
  const answer = await call(w, "/hosts", { method: "POST", json: { name, code } });
  assert.equal(answer.status, 201, JSON.stringify(answer.body));
  return answer.body.key as string;
}

const online = (w: Worker, key: string, extra: object = {}) =>
  connect(w, key, { claude: 20 }, { verification: 20, ...extra });

/** A world with the two limited stations `boxa` and `boxb`. */
async function limited() {
  const base = await world();
  const a = await station(base.w, "boxa", ["acme/a"]);
  const b = await station(base.w, "boxb", ["acme/b"]);
  return { ...base, a, b };
}

const wakeBody = (repo: string, stage: Stage, issue = 1, assignee?: number) =>
  stage === "verify"
    ? { repo, stage }
    : { repo, stage, issue, assignee: assignee ?? ownerId };

const verifyStage = (repo: string) =>
  ({ repo, stage: "verify", verifyStage: { stage: "test", target } });

const wake = async (w: Worker, key: string, body: Record<string, unknown>) =>
  (await addJob(w, key, body)).body.id as string;

const token = (w: Worker, key: string, id: string) =>
  call(w, `/jobs/${id}/token`, { method: "POST", token: key });

const proposalOf = (w: Worker, key: string, id: string) =>
  call(w, `/jobs/${id}/proposal`, { token: key });

const stored = (w: Worker, id: string) => w.state.storage.data.get(jobKey(id)) as Job;

/** What the last token of a request was minted with. */
const minted = (w: Worker) =>
  w.deps.calls.filter(({ url }) => url === mintPath).at(-1)!.body;

const status = async (w: Worker, key: string) =>
  (await call(w, "/status", { token: key })).body as {
    jobs: Array<{ repo: string; state: string; waiting?: string; host?: string }>;
    records: Array<{ host: string; repo: string }>;
    shared: { total: number; busy: number };
  };

const hosts = async (w: Worker) =>
  (await call(w, "/hosts", { token: userToken })).body.hosts as
    Array<{ name: string; repos?: string[] }>;

const types = (socket: FakeSocket) => socket.messages().map(({ type }) => type);

describe("two limited stations of one creator", () => {
  const wakes = (repo: string) => [
    ...stages.map((stage) => [stage, wakeBody(repo, stage)] as const),
    ["a verification stage", verifyStage(repo)] as const,
  ];

  for (const [index, [name]] of wakes("acme/a").entries()) {
    it(`give neither the other's job or token: ${name}`, async () => {
      const { w, own, a, b } = await limited();
      const sockets = [await online(w, a), await online(w, b)];
      const keys = [a, b];
      const jobs = [];
      for (const repo of ["acme/a", "acme/b"]) {
        jobs.push(await wake(w, own, wakes(repo)[index][1]));
      }
      for (const [at, id] of jobs.entries()) {
        assert.deepEqual(jobIds(sockets[at]), [id]);
        const other = 1 - at;
        assert.equal((await token(w, keys[other], id)).body.code, "JOB_NOT_YOURS");
        assert.equal((await proposalOf(w, keys[other], id)).body.code, "JOB_NOT_YOURS");
        // Even a job put on the other station by force gives it nothing.
        const job = stored(w, id);
        await w.storage.put(jobKey(id), { ...job, host: `${ownerId}:box${"ab"[other]}` });
        assert.equal((await token(w, keys[other], id)).body.code, "REPO_NOT_SERVED");
        await w.storage.put(jobKey(id), job);
        assert.equal((await token(w, keys[at], id)).status, 200);
        const body = minted(w) as { repository_ids: number[]; permissions?: object };
        assert.deepEqual(body.repository_ids, [at + 1]);
        assert.deepEqual(body.permissions, job.verifyStage === undefined
          ? undefined
          : { contents: "read", statuses: "write" });
      }
    });
  }

  it("may wake only their own repositories", async () => {
    const { w, a } = await limited();
    for (const repo of ["acme/b", "acme/c", "acme/unknown"]) {
      const answer = await addJob(w, a, wakeBody(repo, "shape"));
      assert.deepEqual([answer.status, answer.body.code], [403, "REPO_NOT_SERVED"]);
    }
    assert.equal((await addJob(w, a, wakeBody("acme/a", "shape"))).status, 202);
    for (const repo of ["acme/a"]) {
      await unregister(w.storage, repo, ownerId);
    }
    const answer = await addJob(w, a, wakeBody("acme/a", "shape", 2));
    assert.equal(answer.body.code, "REPO_NOT_REGISTERED");
  });

  it("set the limit of their passes and reach nothing of the installation", async () => {
    const { w, own, a } = await limited();
    const socket = await online(w, a);
    const id = await wake(w, own, { repo: "acme/a", stage: "verify" });
    assert.deepEqual(jobIds(socket), [id]);
    const set = await call(w, `/jobs/${id}/limit`,
      { method: "POST", token: a, json: { minutes: 5 } });
    assert.equal(set.status, 200, JSON.stringify(set.body));
    const unknown = "00000000-0000-0000-0000-000000000000";
    for (const [path, method] of [
      ["/status", "GET"],
      [`/hosts/commands/${unknown}/done`, "POST"],
      [`/hosts/commands/${unknown}/started`, "POST"],
    ]) {
      const answer = await call(w, path, { method, token: a });
      assert.equal(answer.body.code, "HOST_NOT_ALLOWED", path);
    }
  });

  it("are told that they may run agent jobs, and no other station is", async () => {
    const { w, own, a } = await limited();
    assert.deepEqual((await online(w, a)).messages()[0],
      { type: "station", agentJobs: true });
    for (const key of [own, await station(w, "old")]) {
      assert.ok(!types(await online(w, key)).includes("station"));
    }
    const socket = await online(w, a);
    socket.failSend = true;
    await w.service.message(socket, JSON.stringify({ type: "hello", slots: {} }));
    assert.equal(socket.closed, undefined);
  });

  it("run only stages when their hello says so", async () => {
    const { w, own, a } = await limited();
    const socket = await online(w, a, { verifyOnly: true });
    await wake(w, own, wakeBody("acme/a", "finish"));
    assert.deepEqual(jobIds(socket), []);
    const id = await wake(w, own, verifyStage("acme/a"));
    assert.deepEqual(jobIds(socket), [id]);
  });
});

describe("a station without a list beside them", () => {
  it("takes their stages and other repositories, never their other jobs", async () => {
    const { w, own } = await limited();
    const socket = await online(w, own);
    for (const [issue, stage] of stages.entries()) {
      await wake(w, own, wakeBody("acme/a", stage, issue + 1));
    }
    assert.deepEqual(jobIds(socket), []);
    const waiting = (await status(w, own)).jobs.map((job) => job.waiting);
    assert.deepEqual([...new Set(waiting)], ["NO_HOST"]);
    const other = await wake(w, own, wakeBody("acme/c", "shape"));
    assert.deepEqual(jobIds(socket), [other]);
    const stage = await wake(w, own, verifyStage("acme/b"));
    assert.deepEqual(jobIds(socket), [other, stage]);
  });

  it("is what a code without repositories still gives", async () => {
    const { w, own } = await world();
    const code = await newCode(w);
    assert.equal(code.body.repos, undefined);
    const key = await station(w, "old");
    const socket = await online(w, key);
    await wake(w, own, wakeBody("acme/a", "finish"));
    assert.deepEqual(jobIds(socket), []);
    const id = await wake(w, own, verifyStage("acme/b"));
    assert.deepEqual(jobIds(socket), [id]);
    assert.equal((await addJob(w, key, wakeBody("acme/b", "shape"))).body.code,
      "HOST_NOT_ALLOWED");
    assert.ok((await hosts(w)).every((host) => host.repos === undefined));
  });

  it("serves the repository as before once the limited one is revoked", async () => {
    const { w, own } = await limited();
    const socket = await online(w, own);
    const id = await wake(w, own, wakeBody("acme/a", "shape"));
    assert.deepEqual(jobIds(socket), []);
    await call(w, `/hosts/${ownerId}/boxa`, { method: "DELETE", token: userToken });
    assert.deepEqual(jobIds(socket), [id]);
    assert.ok(!w.state.storage.data.has(`named:${ownerId}:boxa`));
    assert.ok(w.state.storage.data.has(`named:${ownerId}:boxb`));
  });
});

describe("a job taken back from a limited station", () => {
  it("is bound to nobody, also after the station is revoked", async () => {
    const { w, a } = await limited();
    await unregister(w.storage, "acme/c", ownerId);
    await register(w.storage, "acme/a", bob, 0, 1);
    const socket = await online(w, a);
    const id = await wake(w, a, { repo: "acme/a", stage: "route", issue: 1 });
    assert.deepEqual(jobIds(socket), [id]);
    socket.close();
    await w.service.closed(socket);
    w.deps.clock.now += 2 * 60 * 60 * 1000;
    await knownLimit(w, 60, "acme/a");
    await webhook(w, "ping", {});
    const [returned] = [...w.state.storage.data]
      .filter(([key]) => key.startsWith("job:")).map(([, job]) => job as Job);
    assert.notEqual(returned.id, id);
    assert.equal(returned.host, undefined);
    assert.equal(returned.member, undefined);
    // A station of another user who registered the repository, not of the creator.
    const { key } = await storeHost(w.storage, bob, "bobbox", 0);
    const bobs = await online(w, key);
    assert.deepEqual(jobIds(bobs), []);
    await call(w, `/hosts/${ownerId}/boxa`, { method: "DELETE", token: userToken });
    assert.deepEqual(jobIds(bobs), [returned.id]);
  });
});

describe("a repository nobody has registered any more", () => {
  it("keeps its queued jobs for the limited station, by the stored name", async () => {
    const { w, own } = await limited();
    const socket = await online(w, own);
    const id = await wake(w, own, wakeBody("acme/a", "shape"));
    await unregister(w.storage, "acme/a", ownerId);
    await wake(w, own, wakeBody("acme/c", "shape"));
    assert.ok(!jobIds(socket).includes(id));
    assert.equal(stored(w, id).host, undefined);
  });
});

describe("the creator taking a limited station's name over", () => {
  it("returns its jobs and never counts the old socket again", async () => {
    const { w, own, a } = await limited();
    await register(w.storage, "acme/a", bob, 0, 1);
    const old = await online(w, a);
    const theirs = await wake(w, a, wakeBody("acme/a", "shape", 1, bob.id));
    const mine = await wake(w, a, wakeBody("acme/a", "shape", 2));
    assert.deepEqual(jobIds(old), [theirs, mine]);
    const spare = await online(w, own);
    w.state.lingerClosed = true;
    await checkIn(w, "boxa");
    assert.deepEqual(old.closed, { code: 4001, reason: "HOST_KEY_REPLACED" });
    assert.ok(!w.state.storage.data.has(`named:${ownerId}:boxa`));
    assert.equal(stored(w, theirs).host, undefined);
    assert.equal(stored(w, mine).host, `${ownerId}:laptop`);
    assert.deepEqual(jobIds(spare), [mine]);
    const sent = old.sent.length;
    old.closed = undefined;
    await w.service.message(old, JSON.stringify({ type: "hello", slots: {} }));
    assert.deepEqual(old.closed, { code: 4001, reason: "HOST_KEY_INVALID" });
    assert.equal(old.sent.length, sent);
    await w.service.closed(old);
    assert.equal(stored(w, theirs).host, undefined);
    assert.equal((await addJob(w, a, wakeBody("acme/a", "shape"))).body.code,
      "HOST_KEY_INVALID");
  });
});

describe("a repository taken out of registration", () => {
  it("gives its station no job, token or Proposal", async () => {
    const { w, own } = await world();
    const a = await station(w, "both", ["acme/a", "acme/b"]);
    await register(w.storage, "acme/a", bob, 0, 1);
    const socket = await online(w, a);
    const id = await wake(w, a, wakeBody("acme/a", "shape"));
    assert.equal((await token(w, a, id)).status, 200);
    assert.deepEqual(minted(w), { repository_ids: [1, 2] });
    await call(w, "/repos/acme/a", { method: "DELETE", token: userToken });
    for (const answer of [await token(w, a, id), await proposalOf(w, a, id)]) {
      assert.equal(answer.body.code, "REPO_NOT_SERVED");
    }
    const queued = await wake(w, a, wakeBody("acme/a", "shape", 2, bob.id));
    assert.deepEqual(jobIds(socket), [id]);
    // Another user still has it registered, and it waits all the same.
    assert.equal(stored(w, queued).host, undefined);
    const kept = await wake(w, own, wakeBody("acme/b", "shape"));
    assert.deepEqual(jobIds(socket), [id, kept]);
    assert.equal((await token(w, a, kept)).status, 200);
    assert.deepEqual(minted(w), { repository_ids: [2] });
    assert.equal((await done(w, a, id)).status, 200);
  });
});

describe("a renamed repository", () => {
  it("is served under its new name once registered under it", async () => {
    const { w, a } = await limited();
    const socket = await online(w, a);
    w.deps.clock.now += 1000;
    assert.equal((await registerRepo(w, "acme/renamed")).status, 200);
    await knownLimit(w, 60, "acme/renamed");
    const id = await wake(w, a, wakeBody("acme/renamed", "shape"));
    assert.deepEqual(jobIds(socket), [id]);
    const shown = (await hosts(w)).find((host) => host.name === "boxa")!;
    assert.deepEqual(shown.repos, ["acme/renamed"]);
  });

  it("follows the id of a delivery when another repository takes its name", async () => {
    const { w, own, a } = await limited();
    const socket = await online(w, a);
    const id = await wake(w, own, wakeBody("acme/a", "shape"));
    await webhook(w, "ping", { repository: { id: 77, full_name: "acme/a" } });
    assert.equal((await token(w, a, id)).body.code, "REPO_NOT_SERVED");
    const spare = await online(w, own);
    const next = await wake(w, own, wakeBody("acme/a", "shape", 2));
    assert.deepEqual(jobIds(socket), [id]);
    assert.deepEqual(jobIds(spare), [next]);
    // With nobody's registration left the stored name is shown.
    await unregister(w.storage, "acme/a", ownerId);
    const shown = (await hosts(w)).find((host) => host.name === "boxa")!;
    assert.deepEqual(shown.repos, ["acme/a"]);
  });
});

describe("the Proposal of a limited station's job", () => {
  async function seeded() {
    const base = await limited();
    const owner = fakeProjects().as("ann", [[{ id: 1, name: "acme/a" }, "admin"]]);
    const context: ProposalContext = { ...owner, storage: base.w.storage };
    const { id } = await createProject(context, "Plan", "acme/a");
    await applyEdits(context, id, 0, [
      { kind: "addSection", number: 1, title: "Goals" },
      { kind: "addRule", section: 0, text: "One." },
    ]);
    await online(base.w, base.a);
    return base;
  }

  it("is given for its own agent job, and no light one", async () => {
    const { w, a } = await seeded();
    const id = await wake(w, a, wakeBody("acme/a", "shape"));
    const answer = await proposalOf(w, a, id);
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    assert.ok(answer.body.proposal);
    const light = await wake(w, a, wakeBody("acme/a", "finish", 2));
    assert.deepEqual((await proposalOf(w, a, light)).body, { proposal: null });
  });

  it("is refused when GitHub answers an id that is not listed", async () => {
    const { w, a } = await seeded();
    const id = await wake(w, a, wakeBody("acme/a", "shape"));
    const real = w.deps.fetch;
    w.deps.fetch = (input, init) =>
      new URL(input as string).pathname === "/repos/acme/a"
        ? Promise.resolve(Response.json({ id: 77 }))
        : real(input, init);
    assert.equal((await proposalOf(w, a, id)).body.code, "REPO_NOT_SERVED");
  });
});

describe("job records and the Live page", () => {
  it("show the creator the record and another user's job as an idle place", async () => {
    const { w, a } = await limited();
    await register(w.storage, "acme/a", bob, 0, 1);
    await online(w, a);
    const id = await wake(w, a, wakeBody("acme/a", "shape", 1, bob.id));
    const live = (await call(w, "/live")).body as {
      jobs: unknown[];
      shared: { total: number; busy: number };
    };
    assert.deepEqual(live.jobs, []);
    assert.deepEqual(live.shared, { total: 40 - 20, busy: 0 });
    await done(w, a, id);
    const { records } = await status(w, (await checkIn(w, "reader")));
    assert.deepEqual(records.map((record) => record.host), ["boxa"]);
  });
});

describe("POST /hosts/codes with repositories", () => {
  const codes = (w: Worker) =>
    [...w.state.storage.data.keys()].filter((key) => key.startsWith("code:"));

  it("answers the names and keeps the ids in every registration", async () => {
    const { w } = await world();
    await register(w.storage, "acme/a", bob, 0);
    const answer = await newCode(w, ["Acme/A", "acme/a"]);
    assert.equal(answer.status, 201, JSON.stringify(answer.body));
    assert.deepEqual(answer.body.repos, ["acme/a"]);
    for (const key of [`repo:acme/a:${bob.id}`, `reg:${bob.id}:acme/a`]) {
      assert.equal((w.state.storage.data.get(key) as { repoId: number }).repoId, 1);
    }
    assert.ok(!logs.join("\n").includes(answer.body.code as string));
  });

  it("refuses what the creator has not registered without asking GitHub", async () => {
    const { w } = await world();
    await register(w.storage, "acme/theirs", bob, 0, 9);
    for (const [repos, status_, code] of [
      [["acme/unknown"], 404, "REPO_NOT_REGISTERED"],
      [["acme/a", "acme/theirs"], 404, "REPO_NOT_REGISTERED"],
      [[], 400, "REPO_INVALID"],
      ["acme/a", 400, "REPO_INVALID"],
    ] as const) {
      const before = w.deps.calls.length;
      const answer = await newCode(w, repos);
      assert.deepEqual([answer.status, answer.body.code], [status_, code]);
      assert.ok(!w.deps.calls.slice(before)
        .some(({ url }) => url === "/installation/repositories"));
    }
    assert.deepEqual(codes(w), []);
  });

  it("refuses a repository the installation does not list", async () => {
    const { w } = await world({ "acme/b": 2 });
    const answer = await newCode(w, ["acme/a"]);
    assert.equal(answer.body.code, "REPO_NOT_IN_INSTALLATION");
    assert.deepEqual(codes(w), []);
  });

  it("stores no code when a registration goes while GitHub answers", async () => {
    const { w } = await world();
    const real = w.deps.fetch;
    w.deps.fetch = async (input, init) => {
      if (new URL(input as string).pathname === "/installation/repositories") {
        await unregister(w.storage, "acme/a", ownerId);
      }
      return real(input, init);
    };
    assert.equal((await newCode(w, ["acme/a"])).body.code, "REPO_NOT_REGISTERED");
    assert.deepEqual(codes(w), []);
  });
});
