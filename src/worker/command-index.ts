// How the records of host commands are found without reading all of them (Proposal
// R2.15, R2.12). The record stays at `cmd:<id>`, so one is read by its id. Two small
// entries lead to it: `cmdhost:<host id>:<id>` while the command is pending, to settle a
// revoked host's commands, and `cmdtime:<created at>:<id>` holding the host id, to find
// the records that are 24 hours old. A request never lists `cmd:`, so it never reads a
// live command it does not need. An entry without its record is harmless: readers skip it
// and delete it.
import type { DurableObjectStorage } from "cloudflare:workers";
import {
  commandHostKey,
  commandHostPrefix,
  commandKey,
  commandOfTimeKey,
  commandPrefix,
  commandsIndexedKey,
  commandTimeKey,
  commandTimesUntil,
} from "./keys.ts";
import type { CommandRecord } from "./host-commands.ts";

/** How long a record is kept. */
export const retentionMs = 24 * 60 * 60 * 1000;

const expired = ({ createdAt }: CommandRecord, now: number) =>
  createdAt + retentionMs <= now;

/**
 * Gives the records that older builds stored, which have no entries, theirs: once for an
 * installation, then it reads the one marker. An expired record is deleted, as the
 * removal of old records does; a pending one is also entered by its host. The marker is
 * written last, so a repeat after a failure does the same again.
 */
export async function indexCommands(
  storage: DurableObjectStorage,
  now: number,
): Promise<void> {
  if ((await storage.get(commandsIndexedKey)) !== undefined) {
    return;
  }
  const records = await storage.list<CommandRecord>({ prefix: commandPrefix });
  const writes: Array<Promise<unknown>> = [];
  for (const [key, record] of records) {
    if (expired(record, now)) {
      writes.push(storage.delete(key));
      continue;
    }
    writes.push(storage.put(commandTimeKey(record.createdAt, record.id), record.host));
    if (record.state === "pending") {
      writes.push(storage.put(commandHostKey(record.host, record.id), true));
    }
  }
  await Promise.all(writes);
  await storage.put(commandsIndexedKey, true);
}

/**
 * Deletes every record that is 24 hours old, however many, with its entries (no timer
 * does it, R1.15). Each is read once, as its time entry, in the request that deletes it;
 * no live command is read. The time entry goes last, so that a failure leaves the rest
 * for the next request.
 */
export async function pruneCommands(
  storage: DurableObjectStorage,
  now: number,
): Promise<void> {
  const old = await storage.list<string>(commandTimesUntil(now - retentionMs));
  if (old.size === 0) {
    return;
  }
  await Promise.all([...old].flatMap(([key, host]) => {
    const id = commandOfTimeKey(key);
    return [storage.delete(commandKey(id)), storage.delete(commandHostKey(host, id))];
  }));
  await Promise.all([...old.keys()].map((key) => storage.delete(key)));
}

/** The record of command `id`, unless it is missing or 24 hours old. */
export async function commandById(
  storage: DurableObjectStorage,
  now: number,
  id: string,
): Promise<CommandRecord | undefined> {
  const record = await storage.get<CommandRecord>(commandKey(id));
  return record === undefined || expired(record, now) ? undefined : record;
}

/** The pending commands of `hostId`. An entry whose command is not pending is removed. */
export async function pendingOf(
  storage: DurableObjectStorage,
  hostId: string,
): Promise<CommandRecord[]> {
  const prefix = commandHostPrefix(hostId);
  const entries = await storage.list({ prefix });
  const found = await Promise.all([...entries.keys()].map(async (key) => {
    const record = await storage.get<CommandRecord>(commandKey(key.slice(prefix.length)));
    if (record?.host === hostId && record.state === "pending") {
      return record;
    }
    await storage.delete(key);
    return undefined;
  }));
  return found.filter((record) => record !== undefined);
}
