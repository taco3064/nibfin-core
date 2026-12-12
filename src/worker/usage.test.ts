// The daily usage counts, through the Worker's entry and real queue objects: one object
// for each installation and the usage object (Proposal R2.16).
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import type { WorkerEnv } from "./config.ts";
import "./fake-cloudflare.test.ts";
import {
  appConfig,
  fakeDeps,
  FakeResponsePair,
  FakeSocket,
  FakeState,
  installationRoutes,
  ownerId,
  type Reply,
  request,
} from "./fake-worker.test.ts";
import { hashKey } from "./hosts.ts";
import {
  countKey,
  expiredKey,
  hostKey,
  jobKey,
  jobPrefix,
  keyIndex,
  limitKey,
  recordPrefix,
  repoKey,
  totalKey,
  userRepoKey,
} from "./keys.ts";
import type { Job } from "./queue.ts";

const { default: worker } = await import("./index.ts");
const { NibfinQueue } = await import("./object.ts");

type ListOptions = Parameters<FakeState["storage"]["list"]>[0];

const hour = 60 * 60 * 1000;
const day = 24 * hour;
/** 10:00 on the day the jobs run. */
const start = Date.parse("2026-12-10T10:00:00Z");
const [d0, d1, d2] = ["2026-12-10", "2026-12-11", "2026-12-12"];

const globals = globalThis as Record<string, unknown>;
let clock = start;
let logs: Array<Record<string, unknown>> = [];

/** What GitHub answers; the App is owned by the user `ownerId` unless a test says. */
let routes: Record<string, Reply> = {};

beforeEach(() => {
  clock = start;
  logs = [];
  routes = {
    ...installationRoutes(),
    ...installationRoutes(false, 43),
    "GET /user": { status: 200, body: { id: ownerId, login: "acme" } },
    "GET /app": { status: 200, body: { owner: { id: ownerId, type: "User" } } },
  };
  globals.WebSocketRequestResponsePair = FakeResponsePair;
  mock.method(console, "log", (line: string) => {
    logs.push(JSON.parse(line) as Record<string, unknown>);
  });
  mock.method(Date, "now", () => clock);
  mock.method(globalThis, "fetch", (input: string, init?: RequestInit) =>
    fakeDeps(routes, clock, () => ({ status: 404 })).fetch(input, init));
});

afterEach(() => {
  mock.restoreAll();
  delete globals.WebSocketRequestResponsePair;
});

const logged = (code: string) => logs.filter((line) => line.code === code);

/** A deployment: its entry and the storage of each of its objects. */
function deployment() {
  const states = new Map<string, FakeState>();
  const objects = new Map<string, InstanceType<typeof NibfinQueue>>();
  /** What sending to the usage object does instead, while set. */
  const broken: { usage?: () => Promise<Response> } = {};
  const stateOf = (name: string) => {
    const state = states.get(name) ?? new FakeState();
    states.set(name, state);
    return state;
  };
  const env: WorkerEnv = {
    QUEUE: {
      idFromName: (name) => name,
      get: (name) => ({
        fetch: async (sent) => {
          if (name === "usage" && broken.usage !== undefined) {
            return broken.usage();
          }
          const id = name as string;
          const object = objects.get(id) ?? new NibfinQueue(stateOf(id), env);
          objects.set(id, object);
          return object.fetch(sent);
        },
      }),
    },
    NIBFIN_APP_CLIENT_ID: appConfig.clientId,
    NIBFIN_APP_PRIVATE_KEY: appConfig.privateKey,
    NIBFIN_WEBHOOK_SECRET: appConfig.webhookSecret,
  };

  /** One request, with the background work of every object it reaches. */
  async function send(sent: Request): Promise<Response> {
    const answer = await worker.fetch(sent, env);
    for (const state of [...states.values()]) {
      await state.idle();
    }
    return answer;
  }

  const installation = (id = 42) => stateOf(`installation:${id}`);
  const usage = () => stateOf("usage").storage;

  function deliver(event: string, payload: object, id = 42) {
    const body = JSON.stringify({ ...payload, installation: { id } });
    const signature = createHmac("sha256", appConfig.webhookSecret)
      .update(body).digest("hex");
    const headers = {
      "x-github-event": event, "x-hub-signature-256": `sha256=${signature}`,
    };
    return send(request("/webhook", { method: "POST", headers, body }));
  }
  const ping = (id = 42) => deliver("ping", {}, id);

  async function done(host: string, id: string, result = "success", installed = 42) {
    const path = `/installations/${installed}/jobs/${id}/done`;
    const answer = await send(
      request(path, { method: "POST", token: `key-${host}`, json: { result } }));
    assert.equal(answer.status, 200, await answer.text());
  }

  const keys = (prefix: string, id = 42) =>
    [...installation(id).storage.data.keys()].filter((key) => key.startsWith(prefix));

  return {
    env, send, deliver, ping, done, installation, usage, broken, keys,
    counted: (on: string, id = 42) => usage().data.get(countKey(on, id)),
    total: (on: string) => usage().data.get(totalKey(on)),
  };
}

type Deployment = ReturnType<typeof deployment>;

async function seedHost(
  w: Deployment,
  userId: number,
  name: string,
  { code = false, id = 42 } = {},
) {
  const host = `${userId}:${name}`;
  const keyHash = await hashKey(`key-${name}`);
  const { data } = w.installation(id).storage;
  data.set(hostKey(host), {
    id: host, userId, login: `u${userId}`, name, keyHash, createdAt: 1,
    ...(code ? { code: true } : {}),
  });
  data.set(keyIndex(keyHash), host);
}

function seedRepo(w: Deployment, repo: string, userId: number, id = 42) {
  const value = { repo, userId, by: `u${userId}`, at: 1 };
  const { data } = w.installation(id).storage;
  data.set(repoKey(repo, userId), value);
  data.set(userRepoKey(userId, repo), value);
  data.set(limitKey(repo), { attemptedAt: start, readAt: start, setting: {} });
}

const jobId = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

/** A job that runs on `host`. */
function seedJob(w: Deployment, n: number, extra: Partial<Job>, id = 42) {
  const job: Job = {
    id: jobId(n), seq: n, queuedAt: 1, repo: "acme/app", subject: { issue: n },
    stage: "shape", writers: [], unconditional: true, startedAt: start,
    provider: "claude", ...extra,
  };
  w.installation(id).storage.data.set(jobKey(job.id), job);
}

function attach(w: Deployment, userId: number, name: string) {
  const socket = new FakeSocket();
  socket.serializeAttachment({
    hostId: `${userId}:${name}`, userId, slots: [["claude", 4]], verification: 2,
    helloAt: start,
  });
  w.installation().acceptWebSocket(socket, [`${userId}:${name}`]);
}

/** The id under which the job about `issue` is queued or runs now. */
function idOf(w: Deployment, issue: number): string {
  const jobs = w.keys(jobPrefix)
    .map((key) => w.installation().storage.data.get(key) as Job);
  const job = jobs.find(({ subject }) => "issue" in subject && subject.issue === issue);
  assert.ok(job?.startedAt !== undefined, `no running job of ${issue}`);
  return job.id;
}

/** Installation 42 runs a mixed day, and installation 43 one job of its own. */
async function mixedDay(): Promise<Deployment> {
  const w = deployment();
  await seedHost(w, ownerId, "laptop");
  await seedHost(w, 2, "desk");
  await seedHost(w, 2, "old");
  await seedHost(w, ownerId, "hosted", { code: true });
  seedRepo(w, "acme/app", ownerId);
  seedRepo(w, "acme/app", 2);
  seedRepo(w, "Acme/Lib", ownerId);
  const mine = { host: `${ownerId}:laptop`, assignee: ownerId };
  seedJob(w, 1, mine);
  seedJob(w, 2, { ...mine, stage: "deliver", repo: "Acme/Lib" });
  seedJob(w, 3, {
    host: `${ownerId}:hosted`, stage: "verify", subject: { verify: true },
    repo: "Acme/Lib", verifyStage: { stage: "test", target: "a".repeat(40) },
  });
  // Stopped by the push below.
  seedJob(w, 4, {
    host: "2:desk", stage: "verify", subject: { verify: true },
    verifyStage: { stage: "test", target: "a".repeat(40) },
  });
  // Taken back from a host that has been offline past the limit.
  seedJob(w, 5, {
    host: `${ownerId}:gone`, assignee: ownerId, stage: "review",
    offlineSince: start - 2 * hour,
  });
  // Queued again by the revoke of its host.
  seedJob(w, 6, { host: "2:old", assignee: 2 });
  // Ends the next day.
  seedJob(w, 7, { host: "2:desk", assignee: 2, stage: "route" });
  attach(w, ownerId, "laptop");
  attach(w, 2, "desk");

  await w.deliver("push", {
    repository: { full_name: "acme/app", default_branch: "main" },
    ref: "refs/heads/main", after: "c".repeat(40),
  });
  const revoked = await w.send(
    request("/installations/42/hosts/self", { method: "DELETE", token: "key-old" }));
  assert.equal(revoked.status, 200);
  await w.done("laptop", jobId(1));
  await w.done("laptop", jobId(2), "AGENT_FAILED");
  await w.done("hosted", jobId(3));
  await w.done("laptop", idOf(w, 5));
  await w.done("desk", idOf(w, 6));

  await seedHost(w, 7, "box", { id: 43 });
  seedJob(w, 8, { host: "7:box", repo: "other/one", stage: "finish" }, 43);
  await w.done("box", jobId(8), "success", 43);
  return w;
}

const first = {
  jobs: 6,
  stages: { shape: 2, deliver: 1, verify: 2, review: 1 },
  succeeded: 4,
  failed: 2,
  issueClosed: 0,
  repos: 2,
  hosts: 3,
};
const second = {
  jobs: 1, stages: { finish: 1 }, succeeded: 1, failed: 0, issueClosed: 0,
  repos: 1, hosts: 1,
};
const both = {
  jobs: 7,
  stages: { shape: 2, deliver: 1, verify: 2, review: 1, finish: 1 },
  succeeded: 5,
  failed: 2,
  issueClosed: 0,
  repos: 3,
  hosts: 4,
};

describe("daily usage counts", () => {
  it("counts a day of mixed jobs at the first request of a later day", async () => {
    const w = await mixedDay();
    assert.equal(w.usage().data.size, 0);
    clock = start + day;
    await w.done("desk", jobId(7));
    await w.ping(43);
    assert.deepEqual(w.counted(d0), first);
    assert.deepEqual(w.counted(d0, 43), second);
    assert.deepEqual(w.total(d0), both);
    const written = w.usage().rows.written;
    await w.ping();
    await w.ping(43);
    assert.equal(w.usage().rows.written, written);

    // The same day sent again moves nothing.
    const body = JSON.stringify({ installation: 42, day: d0, count: first });
    await w.env.QUEUE.get("usage")
      .fetch(new Request("https://w.example/usage/days", { method: "POST", body }));
    assert.deepEqual([w.counted(d0), w.total(d0)], [first, both]);

    // The run that ended the next day counts on that day.
    clock = start + 2 * day;
    await w.ping();
    assert.deepEqual(w.counted(d1), {
      jobs: 1, stages: { route: 1 }, succeeded: 1, failed: 0, issueClosed: 0,
      repos: 1, hosts: 1,
    });
  });

  it("stores numbers only", async () => {
    const w = await mixedDay();
    clock = start + day;
    await w.ping();
    await w.ping(43);
    for (const [key, value] of w.usage().data) {
      assert.match(key, /^(count:[\d-]+:\d+|total:[\d-]+|meta:expired)$/);
      if (key === expiredKey) {
        assert.match(value as string, /^\d{4}-\d{2}-\d{2}$/);
        continue;
      }
      const { stages, ...numbers } = value as { stages: object };
      const values: unknown[] =
        [...Object.values(numbers), ...Object.values<unknown>({ ...stages })];
      for (const number of values) {
        assert.equal(typeof number, "number");
      }
      for (const stage of Object.keys(stages)) {
        assert.match(stage, /^(shape|deliver|verify|review|finish)$/);
      }
    }
  });

  it("counts a quiet installation however late its next request comes", async () => {
    const w = await mixedDay();
    clock = start + 5 * day;
    await w.ping();
    assert.deepEqual(w.counted(d0), first);
    assert.deepEqual(logged("USAGE_DAY_DROPPED"), []);
  });

  it("counts what is left at removal and keeps it", async () => {
    const w = await mixedDay();
    clock = start + day;
    await w.ping(43);
    await w.done("desk", jobId(7));
    clock = start + 2 * day;
    seedJob(w, 9, { host: `${ownerId}:laptop` });
    await w.done("laptop", jobId(1));
    await w.deliver("installation", { action: "deleted" });
    assert.equal(w.installation().storage.data.size, 0);
    assert.deepEqual(w.counted(d0), first);
    assert.equal((w.counted(d1) as { jobs: number }).jobs, 1);
    assert.deepEqual(w.total(d0), both);
    assert.deepEqual(w.counted(d0, 43), second);
  });

  it("counts the removal day, and removes also when counting fails", async () => {
    const w = await mixedDay();
    await w.deliver("installation", { action: "deleted" });
    assert.deepEqual(w.counted(d0), first);

    for (const [fail, error] of [
      [() => Promise.resolve(new Response("", { status: 500 })), "HTTP_500"],
      [() => Promise.reject(new TypeError("no object")), "WORKER_FAILED"],
      [() => Promise.reject(new Error(
        "Exceeded allowed rows written in Durable Objects free tier.")),
      "CLOUDFLARE_QUOTA_EXCEEDED"],
    ] as const) {
      logs = [];
      const failing = await mixedDay();
      failing.broken.usage = fail;
      await failing.deliver("installation", { action: "deleted" });
      assert.equal(failing.installation().storage.data.size, 0);
      assert.deepEqual(logged("USAGE_COUNT_FAILED"),
        [{ code: "USAGE_COUNT_FAILED", installation: 42, day: d0, error }]);
    }
  });

  it("removes an installation that ran nothing, or whose records fail", async () => {
    const w = deployment();
    await w.deliver("installation", { action: "deleted" });
    assert.equal(w.usage().data.size, 0);

    const failing = await mixedDay();
    const { storage } = failing.installation();
    const list = storage.list.bind(storage);
    storage.list = <T>(options: ListOptions) =>
      options.start?.startsWith(recordPrefix)
        ? Promise.reject(new Error("unreadable"))
        : list<T>(options);
    await failing.deliver("installation", { action: "deleted" });
    assert.equal(storage.data.size, 0);
    assert.deepEqual(logged("USAGE_COUNT_FAILED"),
      [{ code: "USAGE_COUNT_FAILED", error: "WORKER_FAILED" }]);
  });

  it("waits for a count in flight before removing", async () => {
    const w = await mixedDay();
    clock = start + day;
    let release: (() => void) | undefined;
    w.broken.usage = () => new Promise((resolve) => {
      release = () => {
        w.broken.usage = undefined;
        resolve(new Response());
      };
    });
    await worker.fetch(request("/installations/42/none"), w.env);
    await worker.fetch(request("/installations/42/none"), w.env);
    const removed = w.deliver("installation", { action: "deleted" });
    // Long enough for the delivery to reach the removal.
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.ok(w.installation().storage.data.size > 0);
    release!();
    assert.equal((await removed).status, 200);
    assert.equal(w.installation().storage.data.size, 0);
  });

  it("sends no empty count for records deleted meanwhile", async () => {
    const w = await mixedDay();
    const { storage } = w.installation();
    const list = storage.list.bind(storage);
    storage.list = <T>(options: ListOptions) =>
      options.start?.startsWith(recordPrefix) && options.limit === undefined
        ? Promise.resolve(new Map<string, T>())
        : list<T>(options);
    clock = start + day;
    await w.send(request("/installations/42/none"));
    assert.equal(w.usage().data.size, 0);
  });
});

describe("records of a day not yet counted", () => {
  it("are kept until the day is counted, then pruned as before", async () => {
    const w = await mixedDay();
    const records = w.keys(recordPrefix).length;
    const broken = () => Promise.resolve(new Response("", { status: 503 }));
    w.broken.usage = broken;
    clock = start + day + hour;
    await w.done("desk", jobId(7));
    assert.equal(w.keys(recordPrefix).length, records + 1);
    assert.equal(logged("USAGE_COUNT_FAILED").length, 1);
    assert.deepEqual(logged("USAGE_DAY_DROPPED"), []);

    w.broken.usage = undefined;
    await w.ping();
    assert.deepEqual(w.counted(d0), first);
    await w.done("desk", jobId(7));
    seedJob(w, 9, { host: `${ownerId}:laptop` });
    await w.done("laptop", jobId(1));
    await w.send(request("/installations/42/status", { token: "key-laptop" }));
    assert.equal(w.keys(recordPrefix).length, 1);
  });

  it("are given up only when a send fails past the deadline", async () => {
    const w = await mixedDay();
    clock = start + day;
    w.broken.usage = () => Promise.reject(new TypeError("no object"));
    await w.done("desk", jobId(7));
    clock = start + 5 * day;
    await w.ping();
    assert.deepEqual(logged("USAGE_DAY_DROPPED").map(({ day: on }) => on), [d0, d1]);
    assert.equal(w.usage().data.size, 0);

    seedJob(w, 9, { host: `${ownerId}:laptop` });
    const status = () =>
      w.send(request("/installations/42/status", { token: "key-laptop" }));
    const answered = await (await status()).json() as { records: unknown[] };
    assert.deepEqual(answered.records, []);
    assert.deepEqual(w.keys(recordPrefix), []);
  });

  it("settles a backlog of several days in one run", async () => {
    const w = deployment();
    await seedHost(w, ownerId, "laptop");
    for (const n of [1, 2, 3]) {
      seedJob(w, n, { host: `${ownerId}:laptop` });
    }
    w.broken.usage = () => Promise.resolve(new Response("", { status: 503 }));
    await w.done("laptop", jobId(1));
    clock = start + day;
    await w.done("laptop", jobId(2));
    w.broken.usage = undefined;
    clock = start + 2 * day;
    await w.done("laptop", jobId(3));
    assert.equal((w.counted(d0) as { jobs: number }).jobs, 1);
    assert.equal((w.counted(d1) as { jobs: number }).jobs, 1);
    assert.equal(w.counted(d2), undefined);
  });
});

describe("jobs stopped at a closed Issue", () => {
  it("are counted apart from succeeded and failed", async () => {
    const w = deployment();
    await seedHost(w, ownerId, "laptop");
    for (const n of [1, 2, 3]) {
      seedJob(w, n, { host: `${ownerId}:laptop` });
    }
    await w.done("laptop", jobId(1));
    await w.done("laptop", jobId(2), "ISSUE_CLOSED");
    await w.done("laptop", jobId(3), "AGENT_FAILED");
    clock = start + day;
    await w.ping();
    const count = {
      jobs: 3, stages: { shape: 3 }, succeeded: 1, failed: 1, issueClosed: 1,
      repos: 1, hosts: 1,
    };
    assert.deepEqual([w.counted(d0), w.total(d0)], [count, count]);
  });

  it("are 0 in counts and totals stored without the number", async () => {
    const w = deployment();
    const old = {
      jobs: 1, stages: { shape: 1 }, succeeded: 1, failed: 0, repos: 1, hosts: 1,
    };
    const next = { ...old, succeeded: 0, issueClosed: 1 };
    const { data } = w.usage();
    data.set(countKey(d0, 42), old);
    data.set(countKey(d0, 43), old);
    data.set(totalKey(d0), {
      jobs: 2, stages: { shape: 2 }, succeeded: 2, failed: 0, repos: 2, hosts: 2,
    });
    const usage = () => w.env.QUEUE.get("usage");
    const read = async () => await (await usage().fetch(new Request(
      `https://w.example/usage/days?from=${d0}&to=${d0}`))).json() as {
      totals: { issueClosed: number }[];
      counts: { issueClosed: number }[];
    };
    const before = await read();
    assert.deepEqual(
      [...before.totals, ...before.counts].map(({ issueClosed }) => issueClosed),
      [0, 0, 0]);

    // One count is sent again with the number, and one without it.
    for (const [installation, count] of [[42, next], [43, old]]) {
      const body = JSON.stringify({ installation, day: d0, count });
      await usage().fetch(
        new Request("https://w.example/usage/days", { method: "POST", body }));
    }
    assert.deepEqual(w.total(d0), {
      jobs: 2, stages: { shape: 2 }, succeeded: 1, failed: 0, issueClosed: 1,
      repos: 2, hosts: 2,
    });
  });
});

describe("retention", () => {
  const count = {
    jobs: 1, stages: { shape: 1 }, succeeded: 1, failed: 0, repos: 1, hosts: 1,
  };
  const ago = (days: number) => new Date(start - days * day).toISOString().slice(0, 10);

  it("deletes by day every installation's counts past 400 days", async () => {
    const w = deployment();
    const post = async (on: string, installation = 42) => {
      const body = JSON.stringify({ installation, day: on, count });
      await w.env.QUEUE.get("usage").fetch(
        new Request("https://w.example/usage/days", { method: "POST", body }));
    };
    const { data } = w.usage();
    data.set(expiredKey, ago(402));
    for (const days of [401, 400, 399]) {
      data.set(countKey(ago(days), 42), count);
      data.set(countKey(ago(days), 43), count);
      data.set(totalKey(ago(days)), count);
    }
    await post(ago(1));
    const counts = [...data.keys()].filter((key) => key.startsWith("count:")).sort();
    assert.deepEqual(counts,
      [countKey(ago(399), 42), countKey(ago(399), 43), countKey(ago(1), 42)].sort());
    assert.equal([...data.keys()].filter((key) => key.startsWith("total:")).length, 4);
    assert.equal(data.get(expiredKey), ago(400));

    await post(ago(400), 44);
    assert.equal(data.get(countKey(ago(400), 44)), undefined);
    assert.equal(logged("USAGE_DAY_EXPIRED").length, 1);
  });

  it("knows no other request", async () => {
    const w = deployment();
    for (const sent of [
      new Request("https://w.example/usage/other"),
      new Request("https://w.example/usage/days", { method: "DELETE" }),
    ]) {
      assert.equal((await w.env.QUEUE.get("usage").fetch(sent)).status, 404);
    }
    assert.equal((await w.send(request("/usage/days"))).status, 404);
  });
});

describe("GET /usage", () => {
  const ask = (w: Deployment, query = `?from=${d0}&to=${d1}`, token = "ghu_x") =>
    w.send(request(`/usage${query}`, { token }));
  const codeOf = async (answer: Response) =>
    [answer.status, ((await answer.json()) as { code: string }).code];

  it("answers the Owner the totals and counts of the range", async () => {
    const w = await mixedDay();
    clock = start + day;
    await w.ping(43);
    await w.ping();
    const answer = await ask(w);
    assert.equal(answer.status, 200);
    assert.deepEqual(await answer.json(), {
      from: d0,
      to: d1,
      totals: [{ day: d0, ...both }],
      counts: [
        { day: d0, installation: 42, ...first },
        { day: d0, installation: 43, ...second },
      ],
    });
    const later = await ask(w, `?from=${d1}&to=2027-01-10`);
    assert.deepEqual(await later.json(),
      { from: d1, to: "2027-01-10", totals: [], counts: [] });
  });

  it("refuses everyone else before any count is read", async () => {
    const w = deployment();
    const refused = [403, "NOT_APP_OWNER"];
    for (const owner of [
      { id: 1, type: "User" },
      { id: ownerId, type: "Organization" },
      { id: ownerId, slug: "enterprise" },
    ]) {
      routes["GET /app"] = { status: 200, body: { owner } };
      assert.deepEqual(await codeOf(await ask(w)), refused);
    }
    assert.deepEqual(await codeOf(await ask(w, undefined, "gho_x")),
      [401, "USER_TOKEN_REQUIRED"]);
    for (const query of [
      "", `?from=${d0}`, `?from=${d1}&to=${d0}`, `?from=2026-02-30&to=${d0}`,
      `?from=2026-13-01&to=${d0}`, "?from=2026-12-01&to=2027-01-01",
      `?from=${d0}&to=${d1}&x=1`, `?from=${d0}&to=${d1}&to=${d1}`,
    ]) {
      assert.deepEqual(await codeOf(await ask(w, query)), [400, "QUERY_INVALID"]);
    }
    assert.equal(w.usage().rows.read, 0);
  });

  it("passes on a used up quota and hides any other failure", async () => {
    const w = deployment();
    w.usage().list = () => Promise.reject(
      new Error("Exceeded allowed rows read in Durable Objects free tier."));
    assert.deepEqual(await codeOf(await ask(w)), [503, "CLOUDFLARE_QUOTA_EXCEEDED"]);
    w.broken.usage = () => Promise.resolve(new Response("", { status: 500 }));
    assert.deepEqual(await codeOf(await ask(w)), [500, "WORKER_FAILED"]);
  });
});
