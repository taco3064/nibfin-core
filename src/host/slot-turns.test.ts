// The turns of jobs that wait in a Worker's queue, in the line of the places that the
// connections of one host share (Proposal R5.97).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { agentKind, SlotPool, verificationKind } from "./slots.ts";

function pool(total = 1, limits: Record<string, number> = {}) {
  const slots = new SlotPool(
    new Map([[agentKind, total], [verificationKind, total]]),
    new Map(Object.entries(limits)));
  const started: string[] = [];
  let changes = 0;
  slots.onChange = () => {
    changes += 1;
  };
  const ask = (owner: string, id: string, kind = agentKind) =>
    slots.request(owner, id, kind, () => started.push(id));
  const declared = (owner: string, kind = agentKind) => slots.declared(owner, kind);
  return { slots, ask, started, declared, changes: () => changes };
}

describe("the turns of jobs that wait in a Worker", () => {
  for (const kind of [agentKind, verificationKind]) {
    for (const [a, b] of [["", "b"], ["b", ""]]) {
      it(`keeps a freed ${kind} place for "${b}" while "${a}" goes on`, () => {
        const p = pool();
        assert.equal(p.ask(a, "a1", kind), true);
        p.slots.setWaiting(b, [kind]);
        p.slots.setWaiting(a, [kind]);
        assert.equal(p.declared(b, kind), 0);
        // The Worker of the first sends its next job before the place is freed.
        assert.equal(p.ask(a, "a2", kind), false);
        p.slots.release(a, "a1");
        // `a2` took its connection's turn, which was behind the other's.
        assert.deepEqual(p.started, []);
        assert.deepEqual([p.declared(a, kind), p.declared(b, kind)], [1, 1]);
        assert.equal(p.ask(b, "b1", kind), true);
        p.slots.setWaiting(b, []);
        p.slots.release(b, "b1");
        assert.deepEqual(p.started, ["a2"]);
      });
    }
  }

  it("lets only what was ahead of a turn go before it", () => {
    const p = pool(2);
    p.ask("a", "a1");
    p.ask("a", "a2");
    p.ask("a", "a3");
    p.slots.setWaiting("b", [agentKind]);
    p.ask("a", "a4");
    p.slots.release("a", "a1");
    assert.deepEqual(p.started, ["a3"]);
    p.slots.release("a", "a2");
    assert.deepEqual(p.started, ["a3"]);
    assert.deepEqual([p.declared("a"), p.declared("b")], [2, 1]);
  });

  it("gives a job its connection's turn, and a new turn the end of the line", () => {
    const p = pool();
    p.ask("c", "c1");
    p.slots.setWaiting("a", [agentKind]);
    p.slots.setWaiting("b", [agentKind]);
    assert.equal(p.ask("b", "b1"), false);
    assert.equal(p.ask("a", "a1"), false);
    p.slots.release("c", "c1");
    assert.deepEqual(p.started, ["a1"]);
    p.slots.release("a", "a1");
    assert.deepEqual(p.started, ["a1", "b1"]);
    // Both turns are still there, in the order the jobs left them.
    p.slots.release("b", "b1");
    assert.deepEqual([p.declared("a"), p.declared("b")], [0, 1]);
  });

  it("changes nothing for a repeated notice or a kind without places", () => {
    const p = pool(1);
    p.slots.setWaiting("b", [agentKind, "scripted"]);
    const before = p.changes();
    p.slots.setWaiting("b", [agentKind]);
    p.slots.setWaiting("a", []);
    assert.equal(p.changes(), before);
  });

  it("starts the waiting job once a turn is withdrawn", () => {
    const p = pool();
    p.ask("a", "a1");
    p.slots.setWaiting("b", [agentKind]);
    p.ask("a", "a2");
    p.slots.release("a", "a1");
    assert.deepEqual(p.started, []);
    p.slots.setWaiting("b", []);
    assert.deepEqual(p.started, ["a2"]);
  });

  it("passes over a connection at its limit, which keeps its position", () => {
    const p = pool(2, { b: 1 });
    p.ask("b", "b1");
    p.ask("a", "a1");
    p.slots.setWaiting("b", [agentKind]);
    p.slots.setWaiting("a", [agentKind]);
    assert.equal(p.ask("a", "a2"), false);
    p.slots.release("a", "a1");
    assert.deepEqual(p.started, ["a2"]);
    p.slots.release("b", "b1");
    p.slots.release("a", "a2");
    assert.deepEqual([p.declared("a"), p.declared("b")], [1, 1]);
  });

  it("never holds back or limits its own connection", () => {
    const p = pool(1, { b: 1 });
    p.slots.setWaiting("b", [agentKind, verificationKind]);
    assert.equal(p.declared("b"), 1);
    assert.equal(p.ask("b", "b1"), true);
    // At its limit, its turns keep nothing from others.
    assert.equal(p.declared("a", verificationKind), 1);
  });

  it("starts a job behind a turn whose connection then reaches its limit", () => {
    const p = pool(1, { a: 1 });
    p.ask("c", "c1");
    p.slots.setWaiting("a", [verificationKind]);
    assert.equal(p.ask("a", "a1"), false);
    assert.equal(p.ask("b", "b1", verificationKind), false);
    p.slots.release("c", "c1");
    assert.deepEqual(p.started, ["a1", "b1"]);
  });

  it("shrinks the kept places when a started job claims one", () => {
    const p = pool();
    p.slots.setWaiting("b", [agentKind]);
    p.slots.claim("a", "a1", agentKind);
    assert.deepEqual([p.declared("a"), p.declared("b")], [1, 0]);
  });

  it("declares the totals to a single connection that has turns", () => {
    const p = pool(2);
    p.slots.setWaiting("", [agentKind]);
    assert.equal(p.declared(""), 2);
    p.ask("", "1");
    assert.equal(p.declared(""), 2);
  });
});
