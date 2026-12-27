// `GET /live`: the build for everyone, and the slots of the Owner's own installation.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import "./fake-cloudflare.test.ts";
import { fakeGitHub } from "../github/fake-github.test.ts";
import { wakeOf } from "../host/job-socket.ts";
import { dispatchStage, type WorkerScope } from "../route/dispatch.ts";
import { workerRoute } from "../stages/fake-worker.test.ts";
import {
  addJob,
  call,
  checkIn,
  connect,
  issuePayload,
  registerRepo,
  settingRoutes,
  userToken,
  webhook,
  type Worker,
} from "./drive-worker.test.ts";
import {
  appKey,
  fakeWorker,
  installationRoutes,
  ownerId,
  type Reply,
  request,
} from "./fake-worker.test.ts";
import { failure } from "./http.ts";
import { wakeOfBody } from "./job-body.ts";
import { type Job, jobUser, ownersJob } from "./queue.ts";
import { route } from "./routes.ts";

const { default: entry } = await import("./index.ts");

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

const bobId = 7;
const installationPath = "GET /app/installations/42";

/** A Worker of installation 42, where `ghu_bob` is a collaborator. */
function worker(
  options: { organization?: boolean; routes?: Record<string, Reply | Reply[]> } = {},
) {
  const w = fakeWorker({
    organization: options.organization,
    routes: {
      "GET /user": { status: 200, body: { id: ownerId, login: "ann" } },
      ...settingRoutes(),
      ...settingRoutes("acme/lib"),
      ...options.routes,
    },
  });
  const real = w.deps.fetch;
  w.deps.fetch = async (input, init) => {
    const auth = new Headers(init?.headers).get("authorization");
    return new URL(input as string).pathname === "/user" && auth === "Bearer ghu_bob"
      ? Response.json({ id: bobId, login: "bob" })
      : real(input, init);
  };
  return w;
}

/** The entry over the objects of `workers`, by installation id. */
function env(workers: Record<number, Worker>, setting?: string) {
  return {
    NIBFIN_APP_CLIENT_ID: "Iv1.client",
    NIBFIN_APP_PRIVATE_KEY: appKey,
    NIBFIN_WEBHOOK_SECRET: "SECRET",
    NIBFIN_LIVE_INSTALLATION: setting,
    QUEUE: {
      idFromName: (name: string) => name,
      get: (name: unknown) => ({
        fetch: async (sent: Request) => {
          const { service } = workers[Number(String(name).split(":")[1])];
          try {
            return await route(service, sent);
          } catch (error) {
            return failure(error);
          }
        },
      }),
    },
  };
}

async function live(w: Worker, setting: string | undefined = "42") {
  const response = await entry.fetch(request("/live"), env({ 42: w }, setting));
  assert.equal(response.status, 200);
  return await response.json() as Record<string, unknown>;
}

const agent = (issue: number, assignee: number | null, repo = "acme/app") =>
  ({ repo, issue, stage: "shape", assignee });

const assigned = (issue: number, title: string) =>
  issuePayload(issue, { title, assignees: [{ id: ownerId }] });

const idle = { total: 1, busy: 0 };

describe("/live", () => {
  it("answers only the build without a usable setting", async () => {
    const w = worker();
    for (const setting of ["", "  ", "abc", "0", "12345678901234567"]) {
      assert.deepEqual(await live(w, setting), { build: null });
    }
    const response = await entry.fetch(request("/live"), env({ 42: w }));
    assert.deepEqual(await response.json(), { build: null });
    assert.equal(
      logs.filter((line) => line.includes("LIVE_INSTALLATION_INVALID")).length, 3);
    assert.equal(w.deps.calls.length, 0);
  });

  it("shows the Owner's hosts and jobs and nobody else's", async () => {
    const w = worker();
    await registerRepo(w);
    await registerRepo(w, "acme/app", "ghu_bob");
    await registerRepo(w, "acme/lib", "ghu_bob");
    const ann = await checkIn(w, "anns");
    const bob = await checkIn(w, "bobs", "ghu_bob");
    await connect(w, ann, { claude: 1 });
    await connect(w, bob, { codex: 1 });
    await webhook(w, "issues", assigned(1, "Owner's work"));
    await addJob(w, ann, agent(2, bobId));
    await addJob(w, ann, agent(3, bobId, "acme/lib"));
    // The route job of the Owner's Issue runs but takes no provider slot.
    const first = await live(w);
    assert.deepEqual(first.hosts, { online: 1, total: 1 });
    assert.deepEqual([first.queued, first.running, first.jobs], [0, 1, []]);

    await addJob(w, ann, agent(4, ownerId));
    await addJob(w, ann, agent(5, ownerId));
    // A collaborator's job waiting in a repository both registered is not counted.
    await addJob(w, ann, agent(6, bobId));
    const second = await live(w);
    assert.deepEqual(second.slots, { claude: { total: 1, busy: 1 } });
    assert.deepEqual([second.queued, second.running], [1, 2]);
    assert.deepEqual(second.jobs, [
      { provider: "claude", repo: "acme/app", issue: 4, stage: "shape" },
    ]);
    const text = JSON.stringify(second);
    for (const hidden of ["anns", "bobs", "codex", "acme/lib", `${ownerId}:`]) {
      assert.ok(!text.includes(hidden), hidden);
    }
  });

  it("counts the shared jobs of old and new hosts for each reader", async () => {
    const w = worker();
    await registerRepo(w);
    await registerRepo(w, "acme/app", "ghu_bob");
    const old = await checkIn(w, "old");
    const bob = await checkIn(w, "bobs", "ghu_bob");
    const shared = await checkIn(w, "shared");
    await connect(w, old, { claude: 1, codex: 1 });
    await connect(w, bob, { codex: 7 });
    await connect(w, shared, { claude: 3, codex: 0 },
      { station: { jobs: 3, providers: ["claude", "codex"] } });
    await addJob(w, old, agent(1, ownerId));
    await addJob(w, old, agent(2, bobId));
    const found = await live(w);
    assert.deepEqual(found.shared, { total: 5, busy: 1 });
    assert.deepEqual(found.providers, { claude: { busy: 1 }, codex: { busy: 0 } });
    assert.deepEqual(found.slots,
      { claude: { total: 4, busy: 1 }, codex: { total: 4, busy: 0 } });
    const own = (await call(w, "/status", { token: bob })).body;
    assert.deepEqual(own.shared, { total: 7, busy: 1 });
    assert.deepEqual(own.providers, { codex: { busy: 1 } });
    // The admin reads every host.
    const all = (await call(w, "/status", { token: old })).body;
    assert.deepEqual(all.shared, { total: 12, busy: 2 });
    assert.deepEqual(all.providers, { claude: { busy: 1 }, codex: { busy: 1 } });
  });

  const busy = (title?: string) => [{
    provider: "claude",
    repo: "acme/app",
    issue: 1,
    ...(title === undefined ? {} : { title }),
    stage: "shape",
  }];

  /** A Worker whose Owner registered `acme/app` and has one host, not yet online. */
  async function ownersWorker() {
    const w = worker();
    await registerRepo(w);
    return { w, key: await checkIn(w) };
  }

  it("shows a busy slot's title, which a wake without one keeps", async () => {
    const { w, key } = await ownersWorker();
    await addJob(w, key, { ...agent(1, ownerId), title: "Titled" });
    await addJob(w, key, agent(1, ownerId));
    await connect(w, key);
    assert.deepEqual((await live(w)).jobs, busy("Titled"));
  });

  it("runs a wake without a usable title, showing none", async () => {
    for (const title of [undefined, "", "  ", "x".repeat(257), 7, null]) {
      const { w, key } = await ownersWorker();
      const added = await addJob(w, key, { ...agent(1, ownerId), title });
      assert.equal(added.status, 202);
      await connect(w, key);
      const { jobs } = await live(w);
      assert.deepEqual(jobs, busy());
    }
  });

  it("keeps no title for a verify wake", () => {
    const wake = wakeOfBody({ repo: "acme/app", stage: "verify", title: "Titled" });
    assert.equal(wake.title, undefined);
  });

  it("shows the title Core sends through the host's job socket", async () => {
    const { w, key } = await ownersWorker();
    const { job } = workerRoute();
    const scope: WorkerScope = {
      kind: "worker",
      client: fakeGitHub().client,
      socket: "/nibfin/out/host.sock",
      job,
      log: () => undefined,
      post: (_socket, _path, body) =>
        addJob(w, key, wakeOf(JSON.stringify(body), job)),
    };
    const route = {
      stage: "shape" as const,
      reason: null,
      assignees: [{ id: ownerId, login: "ann" }],
    };
    const repo = { owner: "acme", repo: "app" };
    assert.equal(await dispatchStage(scope, repo, 1, route, "Titled"), true);
    await connect(w, key);
    assert.deepEqual((await live(w)).jobs, busy("Titled"));
  });

  it("counts the Owner's queued job while their hosts are offline", async () => {
    const w = worker();
    await registerRepo(w);
    const key = await checkIn(w);
    await addJob(w, key, agent(1, ownerId));
    const found = await live(w);
    assert.deepEqual(found.hosts, { online: 0, total: 1 });
    assert.deepEqual([found.queued, found.running, found.jobs], [1, 0, []]);
  });

  it("leaves another user's stage on the Owner's code host out", async () => {
    const w = worker();
    await registerRepo(w, "acme/lib", "ghu_bob");
    const created = await call(w, "/hosts/codes", { method: "POST", token: userToken });
    const hosted = await call(w, "/hosts", {
      method: "POST",
      json: { name: "hosted", code: created.body.code },
    });
    const socket = await connect(w, hosted.body.key as string, {},
      { verification: 1 });
    const bob = await checkIn(w, "bobs", "ghu_bob");
    const woken = await addJob(w, bob, {
      repo: "acme/lib",
      stage: "verify",
      verifyStage: { stage: "test", target: "b".repeat(40) },
    });
    assert.deepEqual(socket.messages().map(({ id }) => id).filter(Boolean),
      [woken.body.id]);
    const found = await live(w);
    assert.deepEqual(found.verification, idle);
    assert.deepEqual([found.queued, found.running], [0, 0]);
    assert.ok(!JSON.stringify(found).includes("acme/lib"));
  });

  it("never shows another installation", async () => {
    const mine = worker();
    const other = fakeWorker({
      routes: {
        ...installationRoutes(false, 43),
        "GET /user": { status: 200, body: { id: ownerId, login: "ann" } },
      },
    });
    other.state.storage.data.set("job:x", {
      id: "x", seq: 1, repo: "acme/other", subject: { issue: 1 }, stage: "shape",
      writers: [], startedAt: 1, host: `${ownerId}:h`, provider: "claude",
    });
    const found = await entry.fetch(request("/live"),
      env({ 42: mine, 43: other }, "42"));
    assert.ok(!(await found.text()).includes("acme/other"));
    assert.equal(other.deps.calls.length, 0);
  });

  it("answers only the build for an organization", async () => {
    const w = worker({ organization: true });
    assert.deepEqual(await live(w), { build: null });
    assert.ok(logs.some((line) => line.includes("LIVE_INSTALLATION_NOT_PERSONAL")));
    await live(w);
    assert.equal(w.deps.calls.length, 1);
  });

  it("reads the account once, and not again for a minute after a failure", async () => {
    const account = { id: ownerId, login: "acme", type: "User" };
    const w = worker({
      routes: {
        [installationPath]: [
          { status: 500 }, { status: 500 }, { status: 500 }, { status: 500 },
          { status: 200, body: { account } },
        ],
      },
    });
    assert.deepEqual(await live(w), { build: null });
    assert.equal(w.deps.calls.length, 4);
    assert.deepEqual(await live(w), { build: null });
    assert.equal(w.deps.calls.length, 4);
    w.deps.clock.now += 60_000;
    const [one, two] = await Promise.all([live(w), live(w)]);
    assert.ok("hosts" in one && "hosts" in two);
    await live(w);
    assert.equal(w.deps.calls.length, 5);
  });

  it("answers only the build after any other failure of the read", async () => {
    const w = worker();
    let failed = false;
    w.deps.now = () => {
      if (!failed) {
        failed = true;
        throw new TypeError("no clock");
      }
      return 0;
    };
    assert.deepEqual(await live(w), { build: null });
    assert.ok(logs.some((line) => line.includes("WORKER_FAILED")));
  });

  it("answers only the build when the object fails", async () => {
    const w = worker();
    const objects = env({}, "42");
    const response = await entry.fetch(request("/live"), objects);
    assert.deepEqual(await response.json(), { build: null });
    w.state.storage.list = () => Promise.reject(new Error("storage"));
    assert.deepEqual(await live(w), { build: null });
    assert.equal(logs.filter((line) => line.includes("LIVE_UNAVAILABLE")).length, 2);
  });

  it("refuses the object's own path from outside", async () => {
    const w = worker();
    const response = await entry.fetch(
      request("/installations/42/live"), env({ 42: w }, "42"));
    assert.equal(response.status, 404);
    assert.equal(w.deps.calls.length, 0);
  });
});

describe("the Owner's jobs", () => {
  const job = (extra: Partial<Job> = {}): Job => ({
    id: "a", seq: 1, queuedAt: 0, repo: "Acme/App", subject: { issue: 1 },
    stage: "shape", writers: [], unconditional: true, ...extra,
  });
  const users = new Map([["acme/app", new Map([[ownerId, 1], [bobId, 1]])]]);
  const registrants = { users, named: [] };
  const own = (extra?: Partial<Job>) => ownersJob(job(extra), ownerId, registrants);

  it("are those the dispatch rule gives the Owner's own hosts", () => {
    assert.equal(own({ assignee: ownerId }), true);
    assert.equal(own({ assignee: bobId }), false);
    assert.equal(own({ member: bobId }), false);
    assert.equal(own({ member: ownerId }), true);
    assert.equal(own({ assignee: null }), true);
    assert.equal(own(), true);
    assert.equal(own({
      assignee: bobId,
      verifyStage: { stage: "test", target: "b" },
    }), true);
    assert.equal(own({ repo: "acme/lib", assignee: ownerId }), false);
    assert.equal(jobUser(job({ assignee: bobId, member: ownerId })), bobId);
  });
});
