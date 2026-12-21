// The pickup of a host command: what a station reports, and what reading the command
// answers until its result arrives.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { unansweredAfterMs } from "./command-progress.ts";
import type { Config, WorkerEnv } from "./config.ts";
import {
  call,
  checkIn,
  connect,
  userToken,
  type Worker,
} from "./drive-worker.test.ts";
import "./fake-cloudflare.test.ts";
import {
  FakeResponsePair,
  fakeWorker,
  installationId,
} from "./fake-worker.test.ts";
import { commandKey } from "./keys.ts";
import { hostTools } from "./mcp-host-tools.ts";
import { route } from "./routes.ts";

(globalThis as { WebSocketRequestResponsePair?: unknown })
  .WebSocketRequestResponsePair = FakeResponsePair;

let logMock: ReturnType<typeof mock.method>;
beforeEach(() => {
  logMock = mock.method(console, "log", () => {});
});
afterEach(() => logMock.mock.restore());

const limit = unansweredAfterMs;
const declared = { version: "1.0.0", starts: true };
const ann = { status: 200, body: { id: 100, login: "ann" } };

async function station(runner: object = declared) {
  const w = fakeWorker({ routes: { "GET /user": ann } });
  const key = await checkIn(w, "laptop");
  await connect(w, key, {}, { runner, station: { jobs: 1, providers: ["claude"] } });
  return { w, key };
}

async function issue(w: Worker) {
  const answer = await call(w, "/hosts/100/laptop/commands", {
    method: "POST",
    token: userToken,
    json: { command: "upgrade", value: null, mode: "apply" },
  });
  return answer.body.id as string;
}

const read = async (w: Worker, id: string) =>
  (await call(w, `/commands/${id}`, { token: userToken })).body;

const progress = async (w: Worker, id: string) => (await read(w, id)).progress;

const post = (w: Worker, key: string, path: string, json: object) =>
  call(w, `/hosts/commands/${path}`, { method: "POST", token: key, json });

const started = (w: Worker, key: string, id: string, at: unknown) =>
  post(w, key, `${id}/started`, { started_at: at });

const done = (w: Worker, key: string, id: string) =>
  post(w, key, `${id}/done`, { result: { state: "done" } });

const iso = (time: number) => new Date(time).toISOString();

describe("an unfinished command", () => {
  it("is sent, then unanswered, and still takes a pickup and a result", async () => {
    const { w, key } = await station();
    const id = await issue(w);
    const sentAt = w.deps.clock.now;
    assert.equal(await progress(w, id), "sent");
    w.deps.clock.now += limit;
    const late = await read(w, id);
    assert.deepEqual([late.state, late.progress], ["pending", "unanswered"]);
    assert.equal(late.picked_up_at, undefined);

    const answer = await started(w, key, id, iso(sentAt + 1000));
    assert.deepEqual(answer.body, { state: "started" });
    const running = await read(w, id);
    assert.deepEqual([running.progress, running.picked_up_at],
      ["running", iso(sentAt + 1000)]);

    await done(w, key, id);
    const finished = await read(w, id);
    assert.deepEqual([finished.state, finished.progress, finished.message],
      ["finished", undefined, undefined]);
    assert.equal(finished.picked_up_at, iso(sentAt + 1000));
  });

  it("is unknown without a declaration, and shows a pickup all the same", async () => {
    const { w, key } = await station({ version: "1.0.0", starts: "yes" });
    const id = await issue(w);
    w.deps.clock.now += 10 * limit;
    assert.equal(await progress(w, id), "unknown");
    await started(w, key, id, iso(w.deps.clock.now));
    assert.equal(await progress(w, id), "running");
  });

  it("is unknown when it was stored before pickups were reported", async () => {
    const { w } = await station();
    const id = await issue(w);
    const { reportsStarts, ...older } =
      (await w.storage.get<{ reportsStarts: boolean }>(commandKey(id)))!;
    assert.equal(reportsStarts, true);
    await w.storage.put(commandKey(id), older);
    w.deps.clock.now += limit;
    assert.equal(await progress(w, id), "unknown");
  });

  it("is never picked up before it was sent or in the future", async () => {
    for (const [offset, shown] of [[-limit, 0], [10 * limit, limit]]) {
      const { w, key } = await station();
      const id = await issue(w);
      const sentAt = w.deps.clock.now;
      w.deps.clock.now += limit;
      await started(w, key, id, iso(sentAt + offset));
      assert.equal((await read(w, id)).picked_up_at, iso(sentAt + shown));
    }
  });

  it("refuses a time it cannot read", async () => {
    const { w, key } = await station();
    const id = await issue(w);
    for (const at of [
      undefined, 5, "", "yesterday", "2026-12-21", "2026-12-21T04:05:06",
      "2026-13-21T04:05:06Z", "2026-12-21T04:05:06.1234567890Z",
    ]) {
      const answer = await started(w, key, id, at);
      assert.equal(answer.body.code, "COMMAND_START_INVALID", String(at));
    }
    const huge = await started(w, key, id, "x".repeat(200_000));
    assert.equal(huge.body.code, "COMMAND_START_INVALID");
    for (const at of [
      "2026-12-21T04:05:06Z", "2026-12-21T04:05:06.123456789+08:00",
    ]) {
      assert.equal((await started(w, key, id, at)).status, 200, at);
    }
  });

  it("keeps the first pickup, and takes none after the result", async () => {
    const { w, key } = await station();
    const id = await issue(w);
    const sentAt = w.deps.clock.now;
    w.deps.clock.now += 5000;
    await started(w, key, id, iso(sentAt + 1000));
    await started(w, key, id, iso(sentAt + 2000));
    assert.equal((await read(w, id)).picked_up_at, iso(sentAt + 1000));

    const other = await issue(w);
    await done(w, key, other);
    assert.equal((await started(w, key, other, iso(sentAt + 6000))).status, 200);
    assert.equal((await read(w, other)).picked_up_at, undefined);
  });

  it("takes a pickup only from the command's own station", async () => {
    const { w } = await station();
    const id = await issue(w);
    const other = await checkIn(w, "other");
    const foreign = await started(w, other, id, iso(w.deps.clock.now));
    assert.equal(foreign.body.code, "COMMAND_NOT_FOUND");
    const code = (await call(w, "/hosts/codes", { method: "POST", token: userToken }))
      .body.code;
    const hosted = (await call(w, "/hosts", {
      method: "POST", json: { name: "hosted", code },
    })).body.key as string;
    const refused = await started(w, hosted, id, iso(w.deps.clock.now));
    assert.equal(refused.body.code, "HOST_NOT_ALLOWED");
    assert.equal(await progress(w, id), "sent");
  });

  it("is not unanswered for having waited behind a long one", async () => {
    const { w, key } = await station();
    const long = await issue(w);
    await started(w, key, long, iso(w.deps.clock.now));
    const waiting = await issue(w);
    w.deps.clock.now += 10 * limit;
    assert.equal(await progress(w, waiting), "queued");

    await done(w, key, long);
    assert.equal(await progress(w, waiting), "sent");
    w.deps.clock.now += limit - 1;
    // A repeated result does not start the wait again.
    await done(w, key, long);
    assert.equal(await progress(w, waiting), "sent");
    w.deps.clock.now += 1;
    assert.equal(await progress(w, waiting), "unanswered");
  });

  it("reads through host_command", async () => {
    const { w, key } = await station();
    const id = await issue(w);
    await started(w, key, id, iso(w.deps.clock.now));
    const env = {
      QUEUE: {
        idFromName: (name: string) => name,
        get: () => ({ fetch: (sent: Request) => route(w.service, sent) }),
      },
    } as unknown as WorkerEnv;
    const tool = hostTools.find(({ definition }) => definition.name === "host_command")!;
    const context = {
      deps: w.deps, env, app: {} as Config, origin: "https://worker.example",
      count: { used: 0 }, userId: 100,
    };
    const found = await tool.run(context, userToken,
      { installation: installationId, id }) as { structuredContent: object };
    const { progress: shown, picked_up_at: at } =
      found.structuredContent as Record<string, unknown>;
    assert.deepEqual([shown, at], ["running", iso(w.deps.clock.now)]);
    assert.match(tool.definition.description, /after 2 minutes/);
  });
});
