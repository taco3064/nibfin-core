import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { SlotPool, verificationKind as verification } from "./slots.ts";

/** A pool of `claude` and verification slots, and what it started later. */
function pool(
  limits: Record<string, number> = {},
  totals: Record<string, number> = { claude: 2, [verification]: 2 },
) {
  const slots = new SlotPool(
    new Map(Object.entries(totals)), new Map(Object.entries(limits)));
  const started: string[] = [];
  let changes = 0;
  slots.onChange = () => {
    changes += 1;
  };
  const ask = (owner: string, id: string, kind = verification) =>
    slots.request(owner, id, kind, () => started.push(id));
  const declared = (owner: string) =>
    [slots.declared(owner, "claude"), slots.declared(owner, verification)];
  return { slots, ask, started, declared, changes: () => changes };
}

describe("the slots two connections share", () => {
  it("fills in arrival order and starts waiting jobs as slots free", () => {
    const p = pool();
    assert.equal(p.ask("", "a1"), true);
    assert.deepEqual(p.declared(""), [2, 2]);
    assert.deepEqual(p.declared("b"), [2, 1]);
    assert.equal(p.ask("b", "b1"), true);
    // Each is told only its own busy count.
    assert.deepEqual([p.declared(""), p.declared("b")], [[2, 1], [2, 1]]);
    assert.equal(p.ask("b", "b2"), false);
    assert.equal(p.ask("", "a2"), false);
    // A waiting job counts as its own connection's.
    assert.deepEqual([p.declared(""), p.declared("b")], [[2, 2], [2, 2]]);
    p.slots.release("", "a1");
    assert.deepEqual(p.started, ["b2"]);
    p.slots.release("b", "b1");
    assert.deepEqual(p.started, ["b2", "a2"]);
  });

  it("makes only the connection at its limit wait", () => {
    const p = pool({ b: 1 });
    assert.deepEqual(p.declared("b"), [1, 1]);
    assert.equal(p.ask("b", "b1", "claude"), true);
    assert.deepEqual(p.declared("b"), [1, 0]);
    assert.equal(p.ask("b", "b2"), false);
    // It keeps no slot from others, and they are not told that it does.
    assert.deepEqual(p.declared(""), [1, 2]);
    assert.equal(p.ask("", "a1"), true);
    assert.equal(p.ask("", "a2"), true);
    p.slots.release("b", "b1");
    assert.deepEqual(p.started, []);
    p.slots.release("", "a1");
    assert.deepEqual(p.started, ["b2"]);
  });

  it("declares the totals to a single connection whatever it holds", () => {
    const p = pool();
    for (const id of ["1", "2", "3"]) {
      p.ask("", id);
      assert.deepEqual(p.declared(""), [2, 2]);
    }
    // A job that already runs takes its slot past the total.
    p.slots.claim("", "4", verification);
    p.slots.claim("", "3", verification);
    assert.deepEqual(p.declared(""), [2, 2]);
    p.slots.release("", "1");
    p.slots.release("", "2");
    assert.deepEqual(p.declared(""), [2, 2]);
    assert.deepEqual(p.started, []);
  });

  it("takes a waiting job out, and ignores a job it does not know", () => {
    const p = pool({}, { [verification]: 1 });
    p.ask("", "1");
    p.ask("b", "2");
    p.slots.release("b", "2");
    const before = p.changes();
    p.slots.release("b", "2");
    p.slots.release("b", "1");
    assert.equal(p.changes(), before);
    p.slots.release("", "1");
    assert.deepEqual(p.started, []);
    assert.equal(p.slots.declared("b", verification), 1);
  });

  it("keeps nothing for a kind the host has no slot of", () => {
    const p = pool({}, { [verification]: 0 });
    assert.equal(p.ask("", "1"), true);
    assert.equal(p.ask("", "2", "scripted"), true);
    p.slots.claim("", "3", verification);
    assert.equal(p.changes(), 0);
    assert.equal(p.slots.declared("", verification), 0);
  });
});
