// What a station says of the jobs that wait on it for a place.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { helloMessage } from "./link.ts";
import { agentKind, SlotPool, verificationKind } from "./slots.ts";

const start = () => undefined;

describe("the jobs that wait for a place", () => {
  it("are each connection's own, of both kinds, and no turn", () => {
    const pool = new SlotPool(
      new Map([[agentKind, 1], [verificationKind, 1]]), new Map());
    pool.request("", "a", agentKind, start);
    pool.request("", "v", verificationKind, start);
    pool.setWaiting("acme", [agentKind]);
    pool.request("", "b", agentKind, start);
    pool.request("", "w", verificationKind, start);
    assert.deepEqual(pool.waiting(""), ["b", "w"]);
    assert.deepEqual(pool.waiting("acme"), []);
    pool.release("", "a");
    pool.release("", "v");
    // The freed agent place is kept for the other connection's turn.
    assert.deepEqual(pool.waiting(""), ["b"]);
  });

  it("include one held back only by its connection's limit", () => {
    const pool = new SlotPool(new Map([[agentKind, 5]]), new Map([["acme", 1]]));
    pool.request("acme", "a", agentKind, start);
    pool.request("acme", "b", agentKind, start);
    assert.deepEqual(pool.waiting("acme"), ["b"]);
  });

  it("are named in hello only while there are any", () => {
    const declared = { jobs: 0, providers: [], verificationSlots: 1 };
    const without = helloMessage(declared);
    assert.equal(helloMessage({ ...declared, waitingJobs: [] }), without);
    assert.equal(helloMessage({ ...declared, waitingJobs: ["a"] }),
      `${without.slice(0, -1)},"waitingJobs":["a"]}`);
  });
});
