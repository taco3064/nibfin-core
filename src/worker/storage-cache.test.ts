// The copy an object's instance keeps of what it read answers as storage would, and
// reads a key or a kind of keys from storage once.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { FakeStorage } from "./fake-worker.test.ts";
import { cachedStorage } from "./storage-cache.ts";

function seeded() {
  const storage = new FakeStorage();
  storage.data.set("job:b", { n: 2 });
  storage.data.set("job:a", { n: 1 });
  storage.data.set("rec:000000000000001:a", { n: 1 });
  return { storage, cache: cachedStorage(storage) };
}

const keys = async (found: Promise<Map<string, unknown>>) => [...(await found).keys()];

describe("the storage cache", () => {
  it("reads a key once, also a missing one", async () => {
    const { storage, cache } = seeded();
    for (let i = 0; i < 2; i += 1) {
      assert.deepEqual(await cache.get("job:a"), { n: 1 });
      assert.equal(await cache.get("job:none"), undefined);
    }
    assert.equal(storage.rows.read, 2);
  });

  it("reads a whole prefix once and answers its keys, ranges and limits", async () => {
    const { storage, cache } = seeded();
    assert.deepEqual(await keys(cache.list({ prefix: "job:" })), ["job:a", "job:b"]);
    await cache.put("job:c", { n: 3 });
    await cache.delete("job:a");
    assert.deepEqual(await keys(cache.list({ prefix: "job:" })), ["job:b", "job:c"]);
    assert.deepEqual(await keys(cache.list({ prefix: "job:", limit: 1 })), ["job:b"]);
    assert.deepEqual(await keys(cache.list({ start: "job:c", end: "job:d" })), ["job:c"]);
    assert.equal(await cache.get("job:a"), undefined);
    assert.equal(storage.rows.read, 2);
  });

  it("keeps nothing of a limited list", async () => {
    const { storage, cache } = seeded();
    await cache.list({ prefix: "job:", limit: 1 });
    await cache.list({ prefix: "job:", limit: 1 });
    assert.equal(storage.rows.read, 2);
  });

  it("never keeps the records", async () => {
    const { storage, cache } = seeded();
    await cache.put("rec:000000000000002:b", { n: 2 });
    for (let i = 0; i < 2; i += 1) {
      await cache.list({ prefix: "rec:" });
      await cache.get("rec:000000000000001:a");
    }
    await cache.delete("rec:000000000000002:b");
    assert.equal(storage.rows.read, 6);
  });

  it("changes nothing when a caller changes what it read or wrote", async () => {
    const { cache } = seeded();
    const read = await cache.get<{ n: number }>("job:a");
    read!.n = 9;
    const written = { n: 5 };
    await cache.put("job:d", written);
    written.n = 9;
    assert.deepEqual(await cache.get("job:a"), { n: 1 });
    assert.deepEqual(await cache.get("job:d"), { n: 5 });
  });

  it("keeps no read that a write overtook", async () => {
    const { storage, cache } = seeded();
    const one = cache.get("job:a");
    const all = cache.list({ prefix: "job:" });
    await cache.put("job:a", { n: 7 });
    await Promise.all([one, all]);
    assert.deepEqual(await cache.get("job:a"), { n: 7 });
    const before = storage.rows.read;
    await cache.list({ prefix: "job:" });
    assert.ok(storage.rows.read > before);
  });

  for (const write of ["put", "delete", "deleteAll"] as const) {
    it(`reads anew after a failed ${write}`, async () => {
      const { storage, cache } = seeded();
      await cache.list({ prefix: "job:" });
      Object.assign(storage, { [write]: () => Promise.reject(new Error("storage")) });
      await assert.rejects(write === "put"
        ? cache.put("job:a", { n: 8 })
        : write === "delete" ? cache.delete("job:a") : cache.deleteAll());
      assert.deepEqual(await cache.get("job:a"), { n: 1 });
    });
  }

  it("answers a reversed list as storage does, from storage for records", async () => {
    const { storage, cache } = seeded();
    assert.deepEqual(await keys(cache.list({ prefix: "job:" })), ["job:a", "job:b"]);
    assert.deepEqual(await keys(cache.list({ prefix: "job:", reverse: true, limit: 1 })),
      ["job:b"]);
    assert.equal(storage.rows.read, 2);
    // A reversed list is no whole prefix, so it is not kept as one.
    const other = seeded();
    assert.deepEqual(await keys(other.cache.list({ prefix: "job:", reverse: true })),
      ["job:b", "job:a"]);
    await keys(other.cache.list({ prefix: "job:" }));
    assert.equal(other.storage.rows.read, 4);
    assert.deepEqual(await keys(cache.list({ prefix: "rec:", reverse: true, limit: 1 })),
      ["rec:000000000000001:a"]);
  });

  it("reads a range of records from storage also after deleteAll", async () => {
    const { storage, cache } = seeded();
    await cache.deleteAll();
    await cache.put("rec:000000000000002:b", { n: 2 });
    const range = { start: "rec:000000000000000", end: "rec;" };
    assert.deepEqual(await keys(cache.list(range)), ["rec:000000000000002:b"]);
    assert.equal(storage.rows.read, 1);
  });

  it("knows that nothing is left after deleteAll", async () => {
    const { storage, cache } = seeded();
    await cache.deleteAll();
    assert.equal(await cache.get("job:a"), undefined);
    assert.deepEqual(await keys(cache.list({ prefix: "job:" })), []);
    assert.equal(storage.rows.read, 0);
  });
});
