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

  it("answers requests under its installation's prefix", async () => {
    const queue = new NibfinQueue(new FakeState(), env);
    const url = "https://w.example/installations/42";
    const status = await queue.fetch(new Request(`${url}/status`));
    assert.equal(status.status, 401);
    for (const path of [`${url}/nothing`, "https://w.example/status"]) {
      assert.equal((await queue.fetch(new Request(path))).status, 404);
    }
  });

  it("answers a missing setting with its code", async () => {
    const keyless = { ...env, NIBFIN_APP_PRIVATE_KEY: undefined };
    const queue = new NibfinQueue(new FakeState(), keyless);
    const url = "https://w.example/installations/42/status";
    const response = await queue.fetch(new Request(url));
    assert.equal(response.status, 500);
    const answer = (await response.json()) as { code: string };
    assert.equal(answer.code, "WORKER_CONFIG_MISSING");
  });

  it("hands host messages to the service and logs a failure", async () => {
    const socket = new FakeSocket();
    await new NibfinQueue(new FakeState(), env).webSocketMessage(socket, "{}");
    assert.deepEqual(socket.closed, { code: 4001, reason: "HOST_KEY_INVALID" });
    const broken = new NibfinQueue(new FakeState(), { ...env, NIBFIN_APP_CLIENT_ID: "" });
    await broken.webSocketMessage(new FakeSocket(), "{}");
    assert.ok(logs.some((line) => line.includes("WORKER_CONFIG_MISSING")));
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
    const broken = new NibfinQueue(new FakeState(), { ...env, NIBFIN_APP_CLIENT_ID: "" });
    const socket = new FakeSocket();
    await broken.webSocketClose(socket);
    assert.deepEqual(socket.closed, { code: 1000, reason: "closed" });
    assert.ok(logs.some((line) => line.includes("WORKER_CONFIG_MISSING")));
    const gone = new FakeSocket();
    gone.failClose = true;
    await new NibfinQueue(new FakeState(), env).webSocketError(gone);
    assert.equal(gone.closed, undefined);
  });
});
