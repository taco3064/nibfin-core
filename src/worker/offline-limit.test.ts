import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import {
  addJob,
  call,
  checkIn,
  connect,
  counts,
  done,
  fileReply,
  userToken,
  jobIds,
  registerRepo,
  settingRoutes,
  webhook,
  type Worker,
} from "./drive-worker.test.ts";
import {
  type FakeSocket,
  fakeWorker,
  ownerId,
  type Reply,
  appConfig,
} from "./fake-worker.test.ts";
import type { LimitRecord } from "./limit-index.ts";
import { requestBudget } from "./offline-limit.ts";
import type { Job } from "./queue.ts";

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

const minute = 60 * 1000;
const contents = (repo = "acme/app") => `/repos/${repo}/contents/.nibfin/settings.json`;
const setting = (minutes: unknown) =>
  fileReply(JSON.stringify({ offlineRequeueMinutes: minutes }));
const down: Reply = { status: 502 };

type Routes = Record<string, Reply | Reply[]>;

/** A Worker that can read settings; `routes` add to or replace the defaults. */
const worker = (routes: Routes = {}) =>
  fakeWorker({
    routes: {
      "GET /user": { status: 200, body: { id: ownerId, login: "ann" } },
      ...settingRoutes(),
      ...routes,
    },
    config: appConfig,
  });

/** Replaces what GitHub answers for the file of `repo` from now on. */
function serve(w: Worker, file: Reply, repo = "acme/app"): void {
  const real = w.deps.fetch;
  w.deps.fetch = async (input, init) => {
    const answer = await real(input, init);
    if (new URL(input as string).pathname !== contents(repo)) {
      return answer;
    }
    if (file === "network") {
      throw new TypeError("fetch failed");
    }
    return new Response(JSON.stringify(file.body ?? {}), { status: file.status });
  };
}

/** Holds every request for a path that ends in `part` until the test lets it go. */
function hold(w: Worker, part: string) {
  const real = w.deps.fetch;
  const pending: Array<() => void> = [];
  let arrived = () => {};
  let holding = true;
  w.state.holding = true;
  w.deps.fetch = (input, init) => {
    if (!holding || !(input as string).endsWith(part)) {
      return real(input, init);
    }
    return new Promise((resolve) => {
      pending.push(() => resolve(real(input, init)));
      arrived();
    });
  };
  return {
    /** Holds no further request, and lets the drivers wait again. */
    stop(): void {
      holding = false;
      w.state.holding = false;
    },
    /** The next held request, as the function that lets it go. */
    async next(): Promise<() => void> {
      while (pending.length === 0) {
        await new Promise<void>((resolve) => (arrived = resolve));
      }
      return pending.shift()!;
    },
  };
}

const jobs = (w: Worker) =>
  [...w.state.storage.data.entries()]
    .filter(([key]) => key.startsWith("job:"))
    .map(([, job]) => job as Job)
    .sort((a, b) => a.seq - b.seq);

const record = (w: Worker, repo = "acme/app") =>
  w.state.storage.data.get(`limit:${repo}`) as LimitRecord | undefined;

const pass = (w: Worker, minutes: number) => (w.deps.clock.now += minutes * minute);

const ping = (w: Worker) => webhook(w, "ping", {});

const push = (w: Worker, repo = "acme/app", ref = "refs/heads/main") =>
  webhook(w, "push", {
    repository: { full_name: repo, default_branch: "main" },
    ref,
    deleted: true,
    after: "0000000000000000000000000000000000000000",
  });

const shape = (issue: number, repo = "acme/app") =>
  ({ repo, issue, stage: "shape", assignee: ownerId });

async function drop(w: Worker, socket: FakeSocket): Promise<void> {
  socket.closed = { code: 1006 };
  await w.service.closed(socket);
}

/** The `type id` of every message sent on the socket. */
const sent = (socket: FakeSocket) =>
  socket.messages().map(({ type, id }) => `${type as string} ${id as string}`);

/** A host `laptop` that runs the Shape job of Issue 1. */
async function running(w = worker(), repos = ["acme/app"]) {
  for (const repo of repos) {
    await registerRepo(w, repo);
  }
  const key = await checkIn(w);
  const slots = { claude: repos.length };
  const socket = await connect(w, key, slots);
  const ids: string[] = [];
  for (const [index, repo] of repos.entries()) {
    ids.push((await addJob(w, key, shape(index + 1, repo))).body.id as string);
  }
  assert.deepEqual(jobIds(socket), ids);
  return { w, key, socket, id: ids[0], ids };
}

async function diagnostics(w: Worker, key: string) {
  const { body } = await call(w, "/status", { token: key });
  return body.diagnostics as Array<{ repo: string; code: string; message: string }>;
}

const taken = (w: Worker, id: string) => !jobs(w).some((job) => job.id === id);

async function openSocket(w: Worker, key: string): Promise<FakeSocket> {
  await call(w, "/hosts/connect", { token: key, headers: { upgrade: "websocket" } });
  return w.state.accepted.at(-1)!.socket;
}

const hello = (w: Worker, socket: FakeSocket, slots = { claude: 1 }) =>
  w.service.message(socket, JSON.stringify({ type: "hello", slots }));

describe("offline limit of a repository", () => {
  it("takes a job back after the repository's own limit", async () => {
    const { w, socket, id } = await running(
      worker(settingRoutes("acme/app", setting(5))),
    );
    await drop(w, socket);
    pass(w, 5);
    await ping(w);
    assert.equal(taken(w, id), false);
    pass(w, 1);
    await ping(w);
    assert.equal(taken(w, id), true);
  });

  it("keeps a job for a limit longer than the default", async () => {
    const { w, socket, id } = await running(
      worker(settingRoutes("acme/app", setting(180))),
    );
    await drop(w, socket);
    pass(w, 179);
    await ping(w);
    assert.equal(taken(w, id), false);
    pass(w, 2);
    await ping(w);
    assert.equal(taken(w, id), true);
  });

  it("gives two jobs of one host their own limits and one token", async () => {
    const routes = {
      ...settingRoutes("acme/app", setting(5)),
      ...settingRoutes("acme/b", setting(30)),
    };
    const { w, socket, ids } = await running(worker(routes), ["acme/app", "acme/b"]);
    await drop(w, socket);
    pass(w, 11);
    const before = w.deps.calls.length;
    await ping(w);
    assert.deepEqual(ids.map((id) => taken(w, id)), [true, false]);
    const calls = w.deps.calls.slice(before);
    const mints = calls.filter(({ method }) => method === "POST");
    assert.deepEqual(mints.map(({ body }) => body), [
      { permissions: { contents: "read" } },
    ]);
    const files = calls.filter(({ url }) => url.endsWith("/.nibfin/settings.json"));
    assert.deepEqual(files.map(({ query, auth }) => [query, auth]), [
      ["", "Bearer ghs_x"],
      ["", "Bearer ghs_x"],
    ]);
    assert.ok(!JSON.stringify([...w.state.storage.data]).includes("ghs_x"));
    assert.ok(!logs.join().includes("ghs_x"));
  });

  it("gives every read request a time limit", async () => {
    const w = worker();
    const signals: unknown[] = [];
    const real = w.deps.fetch;
    w.deps.fetch = (input, init) => {
      // The reads of the repository, not those that identify the caller.
      if (/\/repos\/[^/]+\/[^/]+\/|\/access_tokens$/.test(input as string)) {
        signals.push(init?.signal);
      }
      return real(input, init);
    };
    await registerRepo(w);
    assert.equal(signals.length, 4);
    assert.ok(signals.every((signal) => signal instanceof AbortSignal));
  });

  it("never adds two offline periods up", async () => {
    const { w, key, socket, id } = await running();
    for (let i = 0; i < 3; i += 1) {
      await drop(w, i === 0 ? socket : w.state.accepted.at(-1)!.socket);
      pass(w, 50);
      await connect(w, key);
    }
    assert.equal(taken(w, id), false);
    assert.equal(jobs(w)[0].away, undefined);
  });

  it("means 60 minutes without a file or an installation", async () => {
    const variants: Routes[] = [
      {},
      { "GET /repos/acme/app/installation": { status: 404 } },
    ];
    for (const routes of variants) {
      const { w, key, socket, id } = await running(worker(routes));
      await drop(w, socket);
      pass(w, 61);
      await ping(w);
      assert.equal(taken(w, id), true);
      assert.deepEqual(await diagnostics(w, key), []);
      assert.deepEqual(w.deps.waits, []);
    }
  });
});

describe("offline limit diagnostics", () => {
  const cases: Array<[string, Reply]> = [
    ["OFFLINE_REQUEUE_INVALID", setting("secretvalue")],
    ["CONFIG_NOT_JSON", fileReply('{"a": secretvalue}')],
    ["CONFIG_NOT_JSON", fileReply("")],
    ["CONFIG_NOT_JSON", fileReply("﻿{}")],
    ["CONFIG_NOT_OBJECT", fileReply('["secretvalue"]')],
    ["CONFIG_NOT_FILE", { status: 200, body: [{ name: "secretvalue" }] }],
    ["CONFIG_NOT_FILE", { status: 200, body: { type: "symlink" } }],
    [
      "CONFIG_TOO_LARGE",
      { status: 200, body: { type: "file", encoding: "none", content: "" } },
    ],
  ];

  for (const [index, [code, file]] of cases.entries()) {
    it(`reports ${code} and applies 60 minutes (case ${index})`, async () => {
      const { w, key, socket, id } = await running(
        worker(settingRoutes("acme/app", file)),
      );
      const [entry, ...more] = await diagnostics(w, key);
      assert.deepEqual(more, []);
      assert.deepEqual([entry.repo, entry.code], ["acme/app", code]);
      assert.match(entry.message, /The default of 60 minutes applies\.$/);
      assert.ok(entry.message.length <= 200);
      assert.ok(!entry.message.includes("secretvalue"));
      assert.ok(!JSON.stringify([...w.state.storage.data]).includes("secretvalue"));
      assert.equal((await counts(w)).hosts.total, 1);
      await drop(w, socket);
      pass(w, 60);
      await ping(w);
      assert.equal(taken(w, id), false);
      pass(w, 2);
      await ping(w);
      assert.equal(taken(w, id), true);
    });
  }

  const oldFile = "/repos/acme/app/contents/.nibfin.json";
  const onlyOld = (old: Reply) =>
    ({ ...settingRoutes(), [`GET ${oldFile}`]: old });
  const paths = (w: Worker) => w.deps.calls.map(({ url }) => url);

  it("reports a repository with only the old file, without using it", async () => {
    const w = worker(onlyOld(setting(5)));
    await registerRepo(w);
    const key = await checkIn(w);
    assert.deepEqual(await diagnostics(w, key), [{
      repo: "acme/app",
      code: "CONFIG_MOVED",
      message: ".nibfin.json in the repository root is no longer read; move it to " +
        ".nibfin/settings.json. The default of 60 minutes applies.",
    }]);
    assert.ok(paths(w).includes(oldFile));
  });

  it("never asks for the old file beside the new one", async () => {
    const w = worker({
      ...onlyOld(setting(0)),
      ...{ [`GET ${contents()}`]: setting(5) },
    });
    await registerRepo(w);
    assert.deepEqual(record(w)?.setting, { minutes: 5 });
    assert.ok(!paths(w).includes(oldFile));
  });

  it("takes a failed read of the old file for a failed read", async () => {
    const w = worker(onlyOld(down));
    await registerRepo(w);
    assert.equal(record(w)?.readAt, undefined);
    assert.ok(logs.at(-1)?.includes("OFFLINE_LIMIT_READ_FAILED"));
  });

  it("takes an answer that is no file for a failed read", async () => {
    for (const body of [{}, { type: "file", encoding: "base64" }, "text"]) {
      const w = worker(settingRoutes("acme/app", { status: 200, body }));
      await registerRepo(w);
      assert.equal(record(w)?.readAt, undefined);
      assert.ok(logs.at(-1)?.includes("OFFLINE_LIMIT_READ_FAILED"));
    }
    const w = worker({ "GET /repos/acme/app/installation": { status: 200, body: {} } });
    await registerRepo(w);
    assert.equal(record(w)?.setting, undefined);
  });

  it("follows pushes to the default branch, and unregistering", async () => {
    const w = worker({ ...settingRoutes("acme/App"), ...settingRoutes("acme/b") });
    await registerRepo(w, "acme/App");
    await registerRepo(w, "acme/b");
    const key = await checkIn(w);
    serve(w, setting(0), "acme/App");
    await push(w, "acme/App", "refs/heads/other");
    assert.deepEqual(await diagnostics(w, key), []);
    await push(w, "acme/App");
    const listed = await diagnostics(w, key);
    assert.deepEqual(listed.map(({ repo }) => repo), ["acme/App"]);
    await call(w, "/repos/acme/App", { method: "DELETE", token: userToken });
    assert.equal(record(w), undefined);
    assert.deepEqual(await diagnostics(w, key), []);
    // A push of a repository that is not registered reads nothing.
    const calls = w.deps.calls.length;
    await push(w, "acme/App");
    assert.equal(w.deps.calls.length, calls);
  });

  it("clears after a correction, and notices a missed push after an hour", async () => {
    const w = worker(settingRoutes("acme/app", setting(0)));
    await registerRepo(w);
    const key = await checkIn(w);
    assert.equal((await diagnostics(w, key)).length, 1);
    serve(w, setting(5));
    pass(w, 60);
    assert.equal((await diagnostics(w, key)).length, 1);
    pass(w, 1);
    // The answer does not wait for the read it starts.
    assert.equal((await diagnostics(w, key)).length, 1);
    assert.deepEqual(await diagnostics(w, key), []);
  });

  it("keeps the last result while a read fails", async () => {
    const w = worker(settingRoutes("acme/app", [setting(0), down]));
    await registerRepo(w);
    const key = await checkIn(w);
    await push(w);
    assert.equal((await diagnostics(w, key)).length, 1);
    assert.equal(record(w)?.readAt, undefined);
  });

  it("applies a raised limit from its push on", async () => {
    const { w, socket, id } = await running();
    serve(w, setting(600));
    await drop(w, socket);
    pass(w, 61);
    // The limit read before the push is still fresh when the push comes.
    await w.storage.put("limit:acme/app", {
      attemptedAt: w.deps.clock.now,
      readAt: w.deps.clock.now,
      setting: { minutes: 60 },
    });
    await push(w);
    assert.equal(taken(w, id), false);
  });

  it("marks the push before the take-back, also of an unreadable payload", async () => {
    const { w, socket, id } = await running();
    await drop(w, socket);
    pass(w, 61);
    const answer = await call(w, "/webhook", {
      method: "POST",
      headers: { "x-github-event": "push" },
      body: "{",
    });
    assert.equal(answer.body.code, "WEBHOOK_PAYLOAD_INVALID");
    assert.equal(taken(w, id), true);
  });
});

describe("offline limit reads that fail or run", () => {
  it("takes nothing back, and tries again a minute later", async () => {
    const { w, socket, id } = await running(worker(settingRoutes("acme/app", down)));
    await drop(w, socket);
    pass(w, 120);
    await ping(w);
    assert.equal(taken(w, id), false);
    const calls = w.deps.calls.length;
    await ping(w);
    assert.equal(w.deps.calls.length, calls);
    serve(w, { status: 404 });
    pass(w, 1);
    await ping(w);
    assert.equal(taken(w, id), true);
  });

  it("answers the event first and takes back when the read ends", async () => {
    const { w, socket, id } = await running();
    await drop(w, socket);
    pass(w, 61);
    const reads = hold(w, contents());
    assert.equal((await ping(w)).status, 200);
    const release = await reads.next();
    assert.equal(taken(w, id), false);
    // Another event leaves the read to the one under way.
    await ping(w);
    await w.state.background.at(-1);
    release();
    await w.state.idle();
    assert.equal(taken(w, id), true);
  });

  it("stores nothing of a read that a push or unregistering replaced", async () => {
    for (const replace of ["push", "delete"]) {
      const w = worker(settingRoutes("acme/app", [setting(0), setting(7)]));
      const reads = hold(w, contents());
      await registerRepo(w);
      const first = await reads.next();
      if (replace === "push") {
        await push(w);
        const second = await reads.next();
        first();
        await w.state.background.at(-2);
        second();
        await w.state.idle();
        assert.deepEqual(record(w)?.setting, { minutes: 7 });
      } else {
        await call(w, "/repos/acme/app", { method: "DELETE", token: userToken });
        first();
        await w.state.idle();
        assert.equal(record(w), undefined);
      }
    }
  });

  it("logs a round that cannot go on and changes no answer", async () => {
    const w = worker();
    await registerRepo(w);
    const key = await checkIn(w);
    pass(w, 61);
    w.state.storage.put = () => Promise.reject(new TypeError("storage"));
    assert.equal((await call(w, "/status", { token: key })).status, 200);
    assert.ok(logs.some((line) => line.includes("OFFLINE_LIMIT_ROUND_FAILED")));
  });
});

describe("offline limit at a reconnect", () => {
  /** A job whose host was away for `minutes`, with a limit that is not known. */
  async function away(minutes: number, routes: Routes = {}) {
    const host = await running(worker(routes));
    await drop(host.w, host.socket);
    pass(host.w, minutes);
    return host;
  }

  it("holds the job back, then sends it once when it is within", async () => {
    const { w, key, id } = await away(50);
    const reads = hold(w, contents());
    const back = await openSocket(w, key);
    await hello(w, back);
    const release = await reads.next();
    assert.deepEqual([back.sent, jobs(w)[0].away], [[], 50 * minute]);
    const listed = (await call(w, "/status", { token: key })).body.jobs;
    assert.deepEqual(listed, [
      {
        repo: "acme/app",
        issue: 1,
        stage: "shape",
        state: "running",
        host: "laptop",
        online: true,
      },
    ]);
    release();
    await w.state.idle();
    assert.deepEqual(sent(back), [`job ${id}`]);
    assert.equal(jobs(w)[0].away, undefined);
  });

  it("takes the job back when it is past, stop before its successor", async () => {
    const { w, key, id } = await away(70);
    const back = await connect(w, key);
    const [next] = jobs(w);
    assert.notEqual(next.id, id);
    assert.equal(next.away, undefined);
    assert.deepEqual(sent(back), [`stop ${id}`, `job ${next.id}`]);
  });

  it("keeps the job when the read fails, however long it was away", async () => {
    const { w, key, id } = await away(500, settingRoutes("acme/app", down));
    const back = await connect(w, key);
    assert.deepEqual(sent(back), [`job ${id}`]);
    assert.equal(jobs(w)[0].away, undefined);
  });

  it("sends a short absence at once", async () => {
    const { w, key, id } = await away(1, settingRoutes("acme/app", down));
    const back = await openSocket(w, key);
    await hello(w, back);
    assert.deepEqual(sent(back), [`job ${id}`]);
    await w.state.idle();
    assert.deepEqual(sent(back), [`job ${id}`]);
  });

  /** What a host gets when the job `id` was kept, or taken back and returned. */
  const expected = (past: boolean, id: string, next: string) =>
    past ? [`stop ${id}`, `job ${next}`] : [`job ${id}`];

  for (const minutes of [50, 70]) {
    const past = minutes > 60;

    it(`judges ${minutes} minutes although the socket drops again`, async () => {
      const { w, key, id } = await away(minutes);
      const reads = hold(w, contents());
      const back = await openSocket(w, key);
      await hello(w, back);
      const release = await reads.next();
      await drop(w, back);
      const dropped = w.deps.clock.now;
      release();
      await w.state.idle();
      reads.stop();
      assert.equal(taken(w, id), past);
      if (!past) {
        assert.equal(jobs(w)[0].offlineSince, dropped);
        pass(w, 11);
        await ping(w);
        assert.equal(taken(w, id), false);
      }
      const again = await connect(w, key);
      const [job] = jobs(w);
      assert.deepEqual(sent(again), expected(past, id, job.id));
    });

    it(`judges ${minutes} minutes at the read of a second hello`, async () => {
      const { w, key, id } = await away(minutes);
      const reads = hold(w, contents());
      const first = await openSocket(w, key);
      await hello(w, first);
      const stale = await reads.next();
      const second = await openSocket(w, key);
      await hello(w, second);
      const fresh = await reads.next();
      stale();
      await w.state.background.at(-2);
      assert.deepEqual([first.sent, second.sent], [[], []]);
      fresh();
      await w.state.idle();
      const [job] = jobs(w);
      assert.deepEqual(first.sent, []);
      assert.deepEqual(sent(second), expected(past, id, job.id));
    });
  }

  it("keeps the period when the host drops and the read fails", async () => {
    const { w, key, id } = await away(70, settingRoutes("acme/app", down));
    const reads = hold(w, contents());
    const back = await openSocket(w, key);
    await hello(w, back);
    const release = await reads.next();
    await drop(w, back);
    release();
    for (let i = 0; i < 3; i += 1) {
      (await reads.next())();
    }
    await w.state.idle();
    assert.deepEqual([taken(w, id), jobs(w)[0].away], [false, 70 * minute]);
  });

  /**
   * Jobs of two repositories whose host was away for `minutes`; a `GET /status` comes
   * while the `hello`'s round reads the first and so reads the second itself.
   */
  async function statusDuringHello(minutes: number, second: Reply) {
    const routes = settingRoutes("acme/b", second, 100);
    const host = await running(
      worker({ ...settingRoutes(), ...routes }),
      ["acme/app", "acme/b"],
    );
    const { w, key, socket } = host;
    await drop(w, socket);
    pass(w, minutes);
    const reads = hold(w, ".nibfin/settings.json");
    const back = await openSocket(w, key);
    await hello(w, back, { claude: 2 });
    const first = await reads.next();
    await call(w, "/status", { token: key });
    const status = await reads.next();
    return { ...host, back, reads, first, status };
  }

  /** What the host must get for its jobs `ids`, which are now `after`. */
  const both = (past: boolean, ids: string[], after: Job[]) =>
    ids.flatMap((id, i) => expected(past, id, after[i].id)).sort();

  for (const [minutes, status] of [[50, 404], [50, 502], [70, 404]]) {
    const past = minutes > 60;
    const title = `${minutes} minutes, ${status}`;

    it(`takes over a status read under way (${title})`, async () => {
      const run = await statusDuringHello(minutes, { status });
      const { w, ids, back, reads } = run;
      reads.stop();
      run.first();
      await w.state.background.at(-2);
      run.status();
      await w.state.idle();
      const after = jobs(w);
      assert.ok(after.every((job) => job.away === undefined));
      assert.deepEqual(sent(back).sort(), both(past, ids, after));
    });

    it(`settles a job after a status read that ended (${title})`, async () => {
      const run = await statusDuringHello(minutes, { status });
      const { w, ids, back, reads } = run;
      reads.stop();
      run.status();
      await w.state.background.at(-1);
      assert.deepEqual(back.sent, []);
      run.first();
      await w.state.idle();
      const after = jobs(w);
      assert.ok(after.every((job) => job.away === undefined));
      assert.deepEqual(sent(back).sort(), both(past, ids, after));
    });
  }

  it("leaves a read to a later hello", async () => {
    const run = await statusDuringHello(50, { status: 404 });
    const { w, key, back, reads } = run;
    const again = await openSocket(w, key);
    await hello(w, again, { claude: 2 });
    // The later hello replaces the read of the first repository, then of the second.
    (await reads.next())();
    const later = await reads.next();
    const claimed = record(w, "acme/b")!.attempt;
    run.first();
    await w.state.background.at(-3);
    assert.equal(record(w, "acme/b")!.attempt, claimed);
    reads.stop();
    later();
    run.status();
    await w.state.idle();
    assert.deepEqual(back.sent, []);
    assert.equal(jobIds(again).length, 2);
  });

  it("settles a job left over by an interrupted hello", async () => {
    for (const next of ["ping", "hello"]) {
      const { w, key, id } = await away(50);
      const reads = hold(w, contents());
      const back = await openSocket(w, key);
      await hello(w, back);
      // This read never ends.
      await reads.next();
      w.deps.fetch = worker().deps.fetch;
      if (next === "ping") {
        await ping(w);
        await w.state.background.at(-1);
        assert.deepEqual(back.sent, []);
        pass(w, 3);
        await ping(w);
        await w.state.background.at(-1);
        assert.deepEqual(sent(back), [`job ${id}`]);
      } else {
        const again = await openSocket(w, key);
        await hello(w, again);
        await w.state.background.at(-1);
        assert.deepEqual(sent(again), [`job ${id}`]);
      }
    }
  });
});

describe("offline limit reads of many repositories", () => {
  const names = (count: number) =>
    Array.from({ length: count }, (_, i) => `acme/r${String(i).padStart(2, "0")}`);
  const allDown = (repos: string[]): Routes => Object.assign(
    {},
    ...repos.map((repo, i) => settingRoutes(repo, down, 100 + i)),
  ) as Routes;
  /** The repositories whose installation the calls since `from` asked for. */
  const asked = (w: Worker, from: number) => [
    ...new Set(
      w.deps.calls
        .slice(from)
        .flatMap(({ url }) => /^\/repos\/(.+)\/installation$/.exec(url)?.[1] ?? []),
    ),
  ];

  it("reads at least two repositories at each status, in turn", async () => {
    const repos = names(6);
    const w = worker(allDown(repos));
    for (const repo of repos) {
      await registerRepo(w, repo);
    }
    const key = await checkIn(w);
    const seen = new Set<string>();
    for (let i = 0; i < 3; i += 1) {
      pass(w, 2);
      const from = w.deps.calls.length;
      await diagnostics(w, key);
      assert.ok(w.deps.calls.length - from <= requestBudget);
      assert.ok(asked(w, from).length >= 2);
      asked(w, from).forEach((repo) => seen.add(repo));
    }
    assert.equal(seen.size, 6);
  });

  it("lets a healthy waiting repository past lasting failures", async () => {
    const failing = names(3);
    const w = worker(allDown(failing));
    const { socket, ids } = await running(w, [...failing, "acme/app"]);
    await drop(w, socket);
    pass(w, 61);
    for (let i = 0; i < 4 && !taken(w, ids[3]); i += 1) {
      const from = w.deps.calls.length;
      await ping(w);
      assert.ok(w.deps.calls.length - from <= requestBudget);
      pass(w, 5);
    }
    assert.equal(taken(w, ids[3]), true);
    assert.deepEqual(ids.slice(0, 3).map((id) => taken(w, id)), [false, false, false]);
  });

  it("sends the held back jobs it cannot read within the limit", async () => {
    const repos = names(5);
    const w = worker(allDown(repos));
    const { key, socket, ids } = await running(w, repos);
    await drop(w, socket);
    pass(w, 90);
    const from = w.deps.calls.length;
    const back = await connect(w, key, { claude: 5 });
    assert.ok(w.deps.calls.length - from <= requestBudget);
    assert.deepEqual(jobIds(back).sort(), [...ids].sort());
    assert.ok(jobs(w).every((job) => job.away === undefined));
    assert.ok(asked(w, from).length < 5);
  });

  it("releases jobs left over for more repositories than a webhook reads", async () => {
    const repos = names(5);
    const w = worker({ ...allDown(repos), ...settingRoutes() });
    const { socket, ids } = await running(w, repos);
    await registerRepo(w);
    // As after an interrupted hello: held back, with the host connected.
    for (const job of jobs(w)) {
      await w.storage.put(`job:${job.id}`, { ...job, away: 90 * minute });
    }
    pass(w, 2);
    const from = w.deps.calls.length;
    await push(w);
    assert.ok(w.deps.calls.length - from <= requestBudget);
    for (const id of ids) {
      assert.equal(jobIds(socket).filter((sent) => sent === id).length, 2);
    }
    assert.ok(jobs(w).every((job) => job.away === undefined));
    // The pushed repository's read waits for a later event.
    assert.ok(!asked(w, from).includes("acme/app"));
    assert.equal(record(w)?.pushed, true);
  });

  it("calls GitHub for nothing on /live or an event with nothing due", async () => {
    const { w, key, id } = await running();
    pass(w, 120);
    const from = w.deps.calls.length;
    await counts(w);
    await done(w, key, id);
    await ping(w);
    assert.equal(w.deps.calls.length, from);
  });
});
