import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import "./fake-cloudflare.test.ts";
import { FakeResponsePair, FakeSocket, FakeState } from "./fake-worker.test.ts";

const { NibfinQueue } = await import("./object.ts");

const env = {
  QUEUE: {
    idFromName: () => "id",
    get: () => ({ fetch: () => Promise.resolve(new Response()) }),
  },
  NIBFIN_OWNER: "ann",
  NIBFIN_OWNER_ID: "100",
  NIBFIN_OWNER_TYPE: "User",
  NIBFIN_APP_CLIENT_ID: "Iv1.client",
  NIBFIN_APP_PRIVATE_KEY: "KEY",
  NIBFIN_WEBHOOK_SECRET: "SECRET",
};

const globals = globalThis as Record<string, unknown>;
let logs: string[] = [];
let logMock: ReturnType<typeof mock.method>;

beforeEach(() => {
  globals.WebSocketRequestResponsePair = FakeResponsePair;
  logs = [];
  logMock = mock.method(console, "log", (line: string) => {
    logs.push(line);
  });
});

afterEach(() => {
  logMock.mock.restore();
  delete globals.WebSocketRequestResponsePair;
});

describe("NibfinQueue", () => {
  it("has Cloudflare answer signs of life from its construction on", () => {
    const state = new FakeState();
    new NibfinQueue(state, env);
    const sign = '{"type":"alive"}';
    assert.deepEqual({ ...state.autoResponse }, { request: sign, response: sign });
  });

  it("answers requests through the routes", async () => {
    const queue = new NibfinQueue(new FakeState(), env);
    const response = await queue.fetch(new Request("https://w.example/live"));
    assert.deepEqual(await response.json(), {
      build: null,
      hosts: { online: 0, total: 0 },
      slots: {},
      verification: { total: 0, busy: 0 },
      queued: 0,
      running: 0,
    });
    const missing = await queue.fetch(new Request("https://w.example/nothing"));
    assert.equal(missing.status, 404);
  });

  it("reports the build commit the bundle was built with", async () => {
    const commit = "0123456789abcdef0123456789abcdef01234567";
    const scope = globalThis as { NIBFIN_BUILD?: string };
    scope.NIBFIN_BUILD = commit;
    try {
      const queue = new NibfinQueue(new FakeState(), env);
      const response = await queue.fetch(new Request("https://w.example/live"));
      assert.equal(((await response.json()) as { build: unknown }).build, commit);
    } finally {
      delete scope.NIBFIN_BUILD;
    }
  });

  it("answers a missing setting with its code", async () => {
    const queue = new NibfinQueue(new FakeState(), { ...env, NIBFIN_OWNER: undefined });
    const response = await queue.fetch(new Request("https://w.example/live"));
    assert.equal(response.status, 500);
    const answer = (await response.json()) as { code: string };
    assert.equal(answer.code, "WORKER_CONFIG_MISSING");
  });

  it("answers the App status without the key and nothing else", async () => {
    const keyless = { ...env, NIBFIN_APP_PRIVATE_KEY: undefined };
    const queue = new NibfinQueue(new FakeState(), keyless);
    const status = await queue.fetch(new Request("https://w.example/app/status"));
    assert.equal(status.status, 401);
    assert.equal(((await status.json()) as { code: string }).code, "GH_TOKEN_MISSING");
    const live = await queue.fetch(new Request("https://w.example/live"));
    assert.equal(((await live.json()) as { code: string }).code, "WORKER_CONFIG_MISSING");
    await queue.webSocketMessage(new FakeSocket(), "{}");
    assert.ok(logs.at(-1)?.includes("WORKER_CONFIG_MISSING"));
  });

  it("hands host messages to the service and logs a failure", async () => {
    const socket = new FakeSocket();
    await new NibfinQueue(new FakeState(), env).webSocketMessage(socket, "{}");
    assert.deepEqual(socket.closed, { code: 4001, reason: "HOST_KEY_INVALID" });
    const broken = new NibfinQueue(new FakeState(), { ...env, NIBFIN_OWNER_ID: "x" });
    await broken.webSocketMessage(new FakeSocket(), "{}");
    assert.ok(logs.some((line) => line.includes("WORKER_CONFIG_INVALID")));
  });

  it("records the offline time at a close or error and completes the close", async () => {
    for (const handler of ["webSocketClose", "webSocketError"] as const) {
      const state = new FakeState();
      const queue = new NibfinQueue(state, env);
      const job = { id: "a", host: "100:desk", startedAt: 1 };
      await state.storage.put("job:a", job);
      const socket = new FakeSocket();
      socket.serializeAttachment({ hostId: "100:desk", userId: 100 });
      await queue[handler](socket);
      assert.deepEqual(socket.closed, { code: 1000, reason: "closed" });
      const kept = await state.storage.get<{ offlineSince: number }>("job:a");
      assert.equal(typeof kept?.offlineSince, "number");
    }
  });

  it("completes a close it cannot record, also of a closed socket", async () => {
    const broken = new NibfinQueue(new FakeState(), { ...env, NIBFIN_OWNER_ID: "x" });
    const socket = new FakeSocket();
    await broken.webSocketClose(socket);
    assert.deepEqual(socket.closed, { code: 1000, reason: "closed" });
    assert.ok(logs.some((line) => line.includes("WORKER_CONFIG_INVALID")));
    const gone = new FakeSocket();
    gone.failClose = true;
    await new NibfinQueue(new FakeState(), env).webSocketError(gone);
    assert.equal(gone.closed, undefined);
  });
});
