import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { FakeSocket } from "./fake-worker.test.ts";
import { cloudflareSockets } from "./socket.ts";

describe("Cloudflare sockets", () => {
  it("makes a WebSocketPair and answers 101 with the client end", () => {
    const globals = globalThis as Record<string, unknown>;
    const original = globals.Response;
    const pair = { 0: new FakeSocket(), 1: new FakeSocket() };
    globals.WebSocketPair = function WebSocketPair() {
      return pair;
    };
    globals.Response = class {
      readonly init: unknown;

      constructor(_body: unknown, init: unknown) {
        this.init = init;
      }
    };
    try {
      assert.deepEqual(cloudflareSockets.pair(), [pair[0], pair[1]]);
      const response = cloudflareSockets.upgrade(pair[0]) as unknown as { init: unknown };
      assert.deepEqual(response.init, { status: 101, webSocket: pair[0] });
    } finally {
      globals.Response = original;
      delete globals.WebSocketPair;
    }
  });
});
