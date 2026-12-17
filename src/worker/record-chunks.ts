// How the installation's job records are stored (Proposal R4.58, R2.15). A request that
// lists the records of the last 24 hours, or of one UTC day, reads one storage row for
// each chunk of up to `chunkSize` records instead of one for each record, so that the
// rows it reads grow by 1 for about every `chunkSize` jobs that ended, not for every job.
//
// A chunk holds records of one UTC day only, and its key is `rec:<time>:<id>` of its
// first record, like a single record's. A record written by an earlier build is a single
// record under the same prefix, told apart by its value; it is read and removed like a
// chunk of one, and no record is ever added to it. Every record leaves storage on the
// same request that would remove it as a single record: after 24 hours, and once its day
// is counted (`usage.ts`).
import type { DurableObjectStorage } from "cloudflare:workers";
import { countedKey, recordKey, recordPrefix, recordsBetween } from "./keys.ts";
import { type JobRecord, recordAge } from "./queue.ts";
import { dayLength, dayOf } from "./usage-days.ts";

/** The most records one chunk holds. */
export const chunkSize = 64;

/** The most entries one request looks at to remove old records. */
const pruned = 8;

/** The stored value of a chunk. */
interface Chunk {
  records: JobRecord[];
}

/** A job record and the id of its job, which its key holds. */
export interface Ended {
  id: string;
  record: JobRecord;
}

const isChunk = (value: unknown): value is Chunk =>
  Array.isArray((value as Partial<Chunk> | null)?.records);

/** The records an entry holds: a chunk's, or a single record. */
const recordsOf = (value: JobRecord | Chunk): JobRecord[] =>
  isChunk(value) ? value.records : [value];

/** The time a key sorts by, which is its first record's end when it was written. */
const keyTime = (key: string) => Number(key.slice(recordPrefix.length).split(":")[0]);

/**
 * The writes that add `entries` to the records, for the caller to issue in its own
 * atomic batch. It reads the newest entry (1 row) and adds to it only a chunk with
 * room whose records ended on the same UTC day; the rest starts new chunks. Nothing but
 * storage may be awaited between this and the writes, so that no other event adds a
 * record in between and loses one.
 */
export async function appendRecords(
  storage: DurableObjectStorage,
  entries: readonly Ended[],
): Promise<() => Array<Promise<unknown>>> {
  if (entries.length === 0) {
    return () => [];
  }
  const newest = await storage.list<JobRecord | Chunk>({
    prefix: recordPrefix,
    reverse: true,
    limit: 1,
  });
  let tail = [...newest][0] as [string, JobRecord | Chunk] | undefined;
  const days = new Map<string, Ended[]>();
  for (const ended of [...entries].sort((a, b) => a.record.endedAt - b.record.endedAt)) {
    const day = dayOf(ended.record.endedAt);
    days.set(day, [...(days.get(day) ?? []), ended]);
  }
  const puts: Array<[string, Chunk]> = [];
  for (const [day, group] of [...days].sort(([a], [b]) => a.localeCompare(b))) {
    let rest = group;
    if (tail !== undefined && isChunk(tail[1])) {
      const [key, chunk] = tail;
      const joins = chunk.records.length < chunkSize &&
        chunk.records.every(({ endedAt }) => dayOf(endedAt) === day) &&
        group[0].record.endedAt >= keyTime(key);
      if (joins) {
        const room = chunkSize - chunk.records.length;
        const added = group.slice(0, room).map(({ record }) => record);
        puts.push([key, { records: [...chunk.records, ...added] }]);
        rest = group.slice(room);
      }
    }
    tail = undefined;
    for (let i = 0; i < rest.length; i += chunkSize) {
      const part = rest.slice(i, i + chunkSize);
      const [first] = part;
      puts.push([
        recordKey(first.record, first.id),
        { records: part.map(({ record }) => record) },
      ]);
    }
  }
  return () => puts.map(([key, chunk]) => storage.put(key, chunk));
}

/**
 * The records that ended from `since` to before `until` (none later without it). The
 * entries in that range are read, and the one entry before it, because a chunk keyed
 * before `since` may hold records after it. Not when `since` starts a UTC day, since
 * a chunk keyed before that holds only records of earlier days.
 */
export async function readRecords(
  storage: DurableObjectStorage,
  since: number,
  until?: number,
): Promise<JobRecord[]> {
  const range = recordsBetween(since, until);
  const found = await storage.list<JobRecord | Chunk>(range);
  const before = since % dayLength === 0
    ? new Map<string, JobRecord | Chunk>()
    : await storage.list<JobRecord | Chunk>({
        prefix: recordPrefix,
        end: range.start,
        reverse: true,
        limit: 1,
      });
  return [...before.values(), ...found.values()]
    .flatMap(recordsOf)
    .filter(({ endedAt }) =>
      endedAt >= since && (until === undefined || endedAt < until));
}

/**
 * When the first record of the entries from `since` to before `until` ended: one entry
 * is read, whatever follows it. A chunk holds one day, so that is the first day too.
 */
export async function firstEnd(
  storage: DurableObjectStorage,
  since: number,
  until?: number,
): Promise<number | undefined> {
  const found = await storage.list<JobRecord | Chunk>({
    ...recordsBetween(since, until),
    limit: 1,
  });
  const ends = [...found.values()].flatMap(recordsOf).map(({ endedAt }) => endedAt);
  return ends.length === 0 ? undefined : Math.min(...ends);
}

/**
 * Removes records older than 24 hours (no timer does it), but none of a day whose usage
 * is not yet counted or given up (`usage.ts`). It looks at the oldest few entries. An
 * entry whose records all go is deleted, one that loses some is written again without
 * them under its key, and the first with none to remove ends the pass.
 */
export async function pruneOld(
  storage: DurableObjectStorage,
  now: number,
): Promise<void> {
  const oldest = await storage.list<JobRecord | Chunk>({
    prefix: recordPrefix,
    limit: pruned,
  });
  // Read whenever there are records, so that history adds no row of its own.
  const counted = oldest.size > 0
    ? await storage.get<string>(countedKey)
    : undefined;
  const removable = ({ endedAt }: JobRecord) =>
    endedAt < now - recordAge && (counted === undefined || dayOf(endedAt) <= counted);
  for (const [key, value] of oldest) {
    const records = recordsOf(value);
    const kept = records.filter((record) => !removable(record));
    if (kept.length === records.length) {
      return;
    }
    if (kept.length === 0) {
      await storage.delete(key);
    } else {
      await storage.put(key, { records: kept });
    }
  }
}
