// The job records stored in chunks: how they are added, read and removed, and that each
// record is removed on the same request as when it was stored on its own (R4.58, R2.12).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { FakeStorage } from "./fake-worker.test.ts";
import { countedKey, jobKey, recordKey } from "./keys.ts";
import type { Job, JobRecord } from "./queue.ts";
import {
  appendRecords,
  chunkSize,
  firstEnd,
  pruneOld,
  readRecords,
} from "./record-chunks.ts";
import { removeDone } from "./verify-stop.ts";

const hour = 60 * 60 * 1000;
const day = 24 * hour;
const start = Date.parse("2026-12-10T00:00:00Z");

const record = (endedAt: number, user = 1): JobRecord => ({
  repo: "acme/app", issue: 1, stage: "route", host: "laptop", user,
  startedAt: endedAt - 1, endedAt, result: "done",
});

const storage = () => new FakeStorage();

/** Appends one record at a time, as every ended job does. */
async function append(s: FakeStorage, endedAt: number, id: string) {
  const writes = await appendRecords(s, [{ id, record: record(endedAt) }]);
  await Promise.all(writes());
}

const entries = (s: FakeStorage) =>
  [...s.data].filter(([key]) => key.startsWith("rec:"))
    .sort(([a], [b]) => a.localeCompare(b));
const stored = (s: FakeStorage) =>
  entries(s).flatMap(([, value]) => (value as { records: JobRecord[] }).records);
const times = (records: JobRecord[]) => records.map(({ endedAt }) => endedAt).sort();

describe("appending records", () => {
  it("adds to the newest chunk until it is full, then starts another", async () => {
    const s = storage();
    for (let i = 0; i < chunkSize + 1; i += 1) {
      await append(s, start + 1000 + i, `a${i}`);
    }
    const found = entries(s);
    assert.equal(found.length, 2);
    assert.deepEqual(found.map(([, value]) => (value as { records: [] }).records.length),
      [chunkSize, 1]);
    // Each chunk is keyed by its first record.
    assert.equal(found[0][0], recordKey(record(start + 1000), "a0"));
    const second = record(start + 1000 + chunkSize);
    assert.equal(found[1][0], recordKey(second, `a${chunkSize}`));
  });

  it("reads one row of the newest entry for each append", async () => {
    const s = storage();
    await append(s, start + 1000, "a");
    s.rows.read = 0;
    await append(s, start + 2000, "b");
    assert.equal(s.rows.read, 1);
  });

  it("starts a new chunk for another UTC day, though the newest has room", async () => {
    const s = storage();
    await append(s, start + 23 * hour, "a");
    await append(s, start + day + hour, "b");
    assert.equal(entries(s).length, 2);
    // And one that ends within the first day later still has a chunk of its own.
    await append(s, start + day + 2 * hour, "c");
    assert.equal(entries(s).length, 2);
    assert.deepEqual(entries(s).map(([, v]) => (v as { records: [] }).records.length),
      [1, 2]);
  });

  it("splits one append that crosses midnight by day", async () => {
    const s = storage();
    const writes = await appendRecords(s, [
      { id: "late", record: record(start + day + 1000) },
      { id: "early", record: record(start + day - 1000) },
    ]);
    await Promise.all(writes());
    const found = entries(s);
    assert.equal(found.length, 2);
    assert.deepEqual(found.map(([, v]) => (v as { records: JobRecord[] }).records
      .map(({ endedAt }) => endedAt)), [[start + day - 1000], [start + day + 1000]]);
  });

  it("splits a long append into chunks and fills the newest first", async () => {
    const s = storage();
    await append(s, start + 1000, "first");
    const many = Array.from({ length: 2 * chunkSize }, (_, i) => ({
      id: `m${i}`, record: record(start + 2000 + i),
    }));
    await Promise.all((await appendRecords(s, many))());
    assert.deepEqual(entries(s).map(([, v]) => (v as { records: [] }).records.length),
      [chunkSize, chunkSize, 1]);
    assert.equal(stored(s).length, 2 * chunkSize + 1);
  });

  it("starts a new chunk for a record that ended before the newest began", async () => {
    const s = storage();
    await append(s, start + 5000, "a");
    await append(s, start + 1000, "b");
    assert.equal(entries(s).length, 2);
    assert.deepEqual(times(await readRecords(s, start + 500)),
      [start + 1000, start + 5000]);
  });

  it("never adds to a record an older build stored on its own", async () => {
    const s = storage();
    const single = record(start + 1000);
    s.data.set(recordKey(single, "old"), single);
    await append(s, start + 2000, "new");
    assert.equal(entries(s).length, 2);
    assert.deepEqual(entries(s)[0][1], single);
  });

  it("writes nothing until the caller issues the writes", async () => {
    const s = storage();
    const writes = await appendRecords(s, [{ id: "a", record: record(start) }]);
    assert.equal(s.rows.written, 0);
    await Promise.all(writes());
    assert.equal(s.rows.written, 1);
    assert.equal((await appendRecords(s, []))().length, 0);
  });

  it("is issued with the job's removal in one batch, with no await between", async () => {
    const s = storage();
    const job = {
      id: "job-1", repo: "acme/app", subject: {}, stage: "route", writers: [],
      unconditional: true, seq: 1, queuedAt: 1,
    } as unknown as Job;
    s.data.set(jobKey(job.id), job);
    // The write order of each tick: every write of a batch is in one tick.
    let tick = 0;
    const ticks: Array<[string, number]> = [];
    const note = (key: string) => {
      ticks.push([key, tick]);
      queueMicrotask(() => {
        tick += 1;
      });
    };
    const put = s.put.bind(s);
    const del = s.delete.bind(s);
    s.put = (key, value) => (note(`put ${key}`), put(key, value));
    s.delete = (key) => (note(`delete ${key}`), del(key));
    await removeDone(s, job, record(start + hour), start + hour);
    const writes = ticks.filter(([key]) => key.startsWith("put rec:") ||
      key.startsWith("delete job:") || key.startsWith("put meta:counted"));
    assert.equal(writes.length, 3);
    assert.equal(new Set(writes.map(([, at]) => at)).size, 1);
    assert.equal(s.data.has(jobKey(job.id)), false);
    assert.equal(stored(s).length, 1);
  });
});

describe("reading records", () => {
  async function filled() {
    const s = storage();
    // Three chunks of the same day, 3 records each.
    for (const [i, at] of [1, 2, 3, 10, 11, 12, 20, 21, 22].entries()) {
      const ended = { id: `r${i}`, record: record(start + at * 1000) };
      const writes = await appendRecords(s, [ended]);
      await Promise.all(writes());
    }
    return s;
  }

  it("takes a range that starts inside a chunk", async () => {
    const s = await filled();
    // One chunk holds all 9; a later one starts nothing new.
    assert.equal(entries(s).length, 1);
    const found = await readRecords(s, start + 11 * 1000);
    assert.deepEqual(times(found).map((at) => (at - start) / 1000), [11, 12, 20, 21, 22]);
    const bounded = await readRecords(s, start + 2 * 1000, start + 12 * 1000);
    assert.deepEqual(times(bounded).map((at) => (at - start) / 1000), [2, 3, 10, 11]);
  });

  it("reads the entry before the range when it does not start a day", async () => {
    const s = storage();
    await append(s, start + hour, "a");
    s.rows.read = 0;
    await readRecords(s, start + 2 * hour);
    // The range, empty, and the one entry before it.
    assert.equal(s.rows.read, 1);
    s.rows.read = 0;
    // A range from a day's start cannot hold the tail of an earlier chunk.
    await readRecords(s, start, start + day);
    assert.equal(s.rows.read, 1);
    assert.deepEqual(await readRecords(s, start + day), []);
  });

  it("reads a mix of single records and chunks", async () => {
    const s = storage();
    const single = record(start + 1000);
    s.data.set(recordKey(single, "old"), single);
    await append(s, start + 2000, "a");
    await append(s, start + 3000, "b");
    assert.deepEqual(times(await readRecords(s, start)),
      [start + 1000, start + 2000, start + 3000]);
    assert.equal(await firstEnd(s, start), start + 1000);
    assert.equal(await firstEnd(s, start + day), undefined);
    assert.equal(await firstEnd(s, start, start + 1000), undefined);
  });

  it("reads a chunk for every chunkSize records, not for each", async () => {
    const s = storage();
    for (let i = 0; i < 300; i += 1) {
      await append(s, start + 1000 + i, `a${i}`);
    }
    s.rows.read = 0;
    const found = await readRecords(s, start + 500);
    assert.equal(found.length, 300);
    // No entry lies before the range, so its read adds no row.
    assert.equal(s.rows.read, Math.ceil(300 / chunkSize));
  });
});

describe("removing old records", () => {
  const notOlder = (s: FakeStorage, now: number) =>
    stored(s).filter(({ endedAt }) => endedAt < now - day);

  it("removes each record once it is past 24 hours, with few jobs a day", async () => {
    const s = storage();
    // 5 jobs a day over 4 days, every day counted as soon as it ends.
    for (let d = 0; d < 4; d += 1) {
      for (let i = 0; i < 5; i += 1) {
        await append(s, start + d * day + (i + 1) * 3 * hour, `d${d}-${i}`);
      }
    }
    for (let at = start + day; at <= start + 6 * day; at += 3 * hour) {
      s.data.set(countedKey, new Date(at - day).toISOString().slice(0, 10));
      // 8 entries are looked at, so more than 4 days of chunks need several requests.
      for (let pass = 0; pass < 3; pass += 1) {
        await pruneOld(s, at);
      }
      assert.deepEqual(notOlder(s, at), [], `at ${new Date(at).toISOString()}`);
    }
    assert.deepEqual(stored(s), []);
    assert.deepEqual(entries(s), []);
  });

  it("rewrites a chunk that lost some records under its key", async () => {
    const s = storage();
    for (let i = 0; i < 5; i += 1) {
      await append(s, start + (i + 1) * 3 * hour, `a${i}`);
    }
    const [[key]] = entries(s);
    s.data.set(countedKey, "2026-12-10");
    // At 07:00 the next day, the records of 03:00 and 06:00 are past 24 hours.
    await pruneOld(s, start + day + 7 * hour);
    const found = entries(s);
    assert.equal(found.length, 1);
    assert.equal(found[0][0], key);
    assert.deepEqual(times(stored(s)).map((at) => (at - start) / hour), [9, 12, 15]);
  });

  it("deletes a chunk whose records all went", async () => {
    const s = storage();
    await append(s, start + hour, "a");
    await append(s, start + 2 * hour, "b");
    s.data.set(countedKey, "2026-12-10");
    await pruneOld(s, start + 2 * day);
    assert.deepEqual(entries(s), []);
  });

  it("keeps every record of an uncounted day, and every one under 24 hours", async () => {
    const s = storage();
    await append(s, start + hour, "a");
    await append(s, start + day + hour, "b");
    await append(s, start + 2 * day + hour, "c");
    // Counted up to the day before the first: nothing of the first day may go.
    s.data.set(countedKey, "2026-12-09");
    await pruneOld(s, start + 5 * day);
    assert.equal(stored(s).length, 3);
    // Counted up to the first day: the first goes, the second is kept.
    s.data.set(countedKey, "2026-12-10");
    await pruneOld(s, start + 5 * day);
    assert.equal(stored(s).length, 2);
    // Under 24 hours old: kept though its day is counted; the second one is not.
    s.data.set(countedKey, "2026-12-12");
    await pruneOld(s, start + 2 * day + 2 * hour);
    assert.deepEqual(times(stored(s)), [start + 2 * day + hour]);
  });

  it("removes single records of an older build as before", async () => {
    const s = storage();
    for (let i = 0; i < 3; i += 1) {
      const single = record(start + i * hour);
      s.data.set(recordKey(single, `o${i}`), single);
    }
    const young = record(start + 3 * day);
    s.data.set(recordKey(young, "young"), young);
    await pruneOld(s, start + 3 * day + hour);
    assert.deepEqual([...s.data.values()], [young]);
  });

  it("reads no row of its own for records when there are none", async () => {
    const s = storage();
    await pruneOld(s, start);
    assert.equal(s.rows.read, 0);
  });
});
