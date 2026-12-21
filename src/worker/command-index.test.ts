// How host command records are found by id, by host and by age without reading every one
// (R2.15), and that each is still kept 24 hours and removed on the first command request
// or revoke after that (R2.12).
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { commandById, indexCommands, pendingOf, pruneCommands } from "./command-index.ts";
import { call, checkIn, connect, userToken, type Worker } from "./drive-worker.test.ts";
import "./fake-cloudflare.test.ts";
import {
  FakeResponsePair,
  FakeStorage,
  fakeWorker,
} from "./fake-worker.test.ts";
import type { CommandRecord } from "./host-commands.ts";
import {
  commandHostKey,
  commandKey,
  commandsIndexedKey,
  commandTimeKey,
} from "./keys.ts";

(globalThis as { WebSocketRequestResponsePair?: unknown })
  .WebSocketRequestResponsePair = FakeResponsePair;

let logMock: ReturnType<typeof mock.method>;
beforeEach(() => {
  logMock = mock.method(console, "log", () => {});
});
afterEach(() => logMock.mock.restore());

const day = 24 * 60 * 60 * 1000;
const ann = { status: 200, body: { id: 100, login: "ann" } };
const worker = () => fakeWorker({ routes: { "GET /user": ann } });
const hostId = "100:laptop";
const uuid = (n: number) => `30000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const commandRecord = (
  id: string,
  host: string,
  state: CommandRecord["state"],
  createdAt: number,
): CommandRecord => ({
  id, host, name: host.split(":")[1], userId: 100, command: "upgrade", value: null,
  mode: "plan", lastProvider: false, createdAt, state,
  ...(state === "pending" ? {} : { doneAt: createdAt, result: { state: "done" } }),
});

/** Stores a record as an older build did, and the entries of a current one when asked. */
async function seed(
  put: (key: string, value: unknown) => Promise<void>,
  record: CommandRecord,
  indexed: boolean,
) {
  await put(commandKey(record.id), record);
  if (indexed) {
    await put(commandTimeKey(record.createdAt, record.id), record.host);
    if (record.state === "pending") {
      await put(commandHostKey(record.host, record.id), true);
    }
  }
}

async function runnerHost(w: Worker, name = "laptop") {
  const key = await checkIn(w, name);
  await connect(w, key, {}, {
    runner: { version: "1.2.3" },
    station: { jobs: 2, providers: ["claude", "codex"] },
  });
  return key;
}

const issue = (w: Worker, host = "laptop") =>
  call(w, `/hosts/100/${host}/commands`, {
    method: "POST",
    token: userToken,
    json: { command: "upgrade", value: null, mode: "plan" },
  });
const read = (w: Worker, id: string) => call(w, `/commands/${id}`, { token: userToken });
const finish = (w: Worker, key: string, id: string) =>
  call(w, `/hosts/commands/${id}/done`, {
    method: "POST", token: key, json: { result: { state: "done" } },
  });

const keys = (w: Worker, prefix: string) =>
  [...w.state.storage.data.keys()].filter((key) => key.startsWith(prefix)).sort();

describe("the command index", () => {
  it("answers a record by its id until it is 24 hours old", async () => {
    const storage = new FakeStorage();
    const record = commandRecord(uuid(1), hostId, "pending", 5000);
    await seed((key, value) => storage.put(key, value), record, true);
    storage.rows.read = 0;
    assert.deepEqual(await commandById(storage, 5000 + day - 1, uuid(1)), record);
    assert.equal(storage.rows.read, 1);
    assert.equal(await commandById(storage, 5000 + day, uuid(1)), undefined);
    assert.equal(await commandById(storage, 5000, uuid(2)), undefined);
  });

  it("lists a host's pending commands and removes entries without one", async () => {
    const storage = new FakeStorage();
    const put = (key: string, value: unknown) => storage.put(key, value);
    await seed(put, commandRecord(uuid(1), hostId, "pending", 5000), true);
    await seed(put, commandRecord(uuid(2), "100:other", "pending", 5000), true);
    // A finished command, and one that is missing, still have an entry here.
    await seed(put, commandRecord(uuid(3), hostId, "done", 5000), false);
    await put(commandHostKey(hostId, uuid(3)), true);
    await put(commandHostKey(hostId, uuid(4)), true);
    const found = await pendingOf(storage, hostId);
    assert.deepEqual(found.map(({ id }) => id), [uuid(1)]);
    assert.deepEqual([...storage.data.keys()].filter((key) => key.startsWith("cmdhost:")),
      [commandHostKey(hostId, uuid(1)), commandHostKey("100:other", uuid(2))].sort());
  });

  it("removes every record 24 hours old, with its entries, and no live one", async () => {
    const storage = new FakeStorage();
    const put = (key: string, value: unknown) => storage.put(key, value);
    const now = 10 * day;
    for (let i = 0; i < 30; i += 1) {
      const host = i % 2 === 0 ? hostId : "100:other";
      await seed(put, commandRecord(uuid(i), host, i % 3 === 0 ? "pending" : "done",
        now - day - i), true);
    }
    // Exactly 24 hours old goes; a millisecond younger stays.
    await seed(put, commandRecord(uuid(100), hostId, "pending", now - day), true);
    await seed(put, commandRecord(uuid(101), hostId, "pending", now - day + 1), true);
    await put(commandsIndexedKey, true);
    storage.rows.read = 0;
    await pruneCommands(storage, now);
    // Each expired command is read once, as its time entry.
    assert.equal(storage.rows.read, 31);
    assert.deepEqual([...storage.data.keys()].filter((key) => key !== commandsIndexedKey)
      .map((key) => key.replace(/^(\w+):.*?([0-9a-f-]{36})$/, "$1 $2")).sort(),
    [`cmd ${uuid(101)}`, `cmdhost ${uuid(101)}`, `cmdtime ${uuid(101)}`]);
    storage.rows.read = 0;
    await pruneCommands(storage, now);
    assert.equal(storage.rows.read, 0);
  });

  it("gives older records their entries once, deleting the expired", async () => {
    const storage = new FakeStorage();
    const put = (key: string, value: unknown) => storage.put(key, value);
    const now = 10 * day;
    await seed(put, commandRecord(uuid(1), hostId, "pending", now - 2 * day), false);
    await seed(put, commandRecord(uuid(2), hostId, "pending", now - 1000), false);
    await seed(put, commandRecord(uuid(3), hostId, "done", now - 2000), false);
    await indexCommands(storage, now);
    assert.deepEqual([...storage.data.keys()].sort(), [
      commandKey(uuid(2)), commandKey(uuid(3)), commandHostKey(hostId, uuid(2)),
      commandsIndexedKey, commandTimeKey(now - 1000, uuid(2)),
      commandTimeKey(now - 2000, uuid(3)),
    ].sort());
    storage.rows.read = 0;
    await indexCommands(storage, now);
    assert.equal(storage.rows.read, 1);
  });
});

describe("the commands of a request, whatever number is stored", () => {
  /** 30 expired commands of two hosts and both states, and 3 live ones. */
  async function crowded(w: Worker) {
    const put = (key: string, value: unknown) => w.storage.put(key, value);
    // Late enough for 24 hours before it to be a time.
    w.deps.clock.now = 10 * day;
    const now = w.deps.clock.now;
    for (let i = 0; i < 30; i += 1) {
      const host = i % 2 === 0 ? hostId : "100:other";
      await seed(put, commandRecord(uuid(i), host, i % 3 === 0 ? "pending" : "done",
        now - day - i), true);
    }
    for (let i = 0; i < 3; i += 1) {
      const record = commandRecord(uuid(200 + i), hostId, "pending", now - 1000 - i);
      await seed(put, record, true);
    }
    await w.storage.put(commandsIndexedKey, true);
  }

  const live = [uuid(200), uuid(201), uuid(202)];
  function removedAll(w: Worker) {
    assert.deepEqual(keys(w, "cmd:"), live.map((id) => commandKey(id)).sort());
    assert.deepEqual(keys(w, "cmdhost:"),
      live.map((id) => commandHostKey(hostId, id)).sort());
    assert.equal(keys(w, "cmdtime:").length, 3);
  }

  it("are removed when one is issued", async () => {
    const w = worker();
    await runnerHost(w);
    await crowded(w);
    const { id } = (await issue(w)).body;
    assert.deepEqual(keys(w, "cmd:"),
      [...live, id as string].map((one) => commandKey(one)).sort());
    assert.equal(keys(w, "cmdhost:").length, 4);
    assert.equal(keys(w, "cmdtime:").length, 4);
  });

  it("are removed when one is read", async () => {
    const w = worker();
    await crowded(w);
    assert.equal((await read(w, live[0])).status, 200);
    removedAll(w);
  });

  it("are removed when a host posts a result", async () => {
    const w = worker();
    const key = await runnerHost(w);
    await crowded(w);
    assert.equal((await finish(w, key, live[0])).status, 200);
    assert.deepEqual(keys(w, "cmd:"), live.map((id) => commandKey(id)).sort());
    // The finished one has no host entry any more.
    assert.deepEqual(keys(w, "cmdhost:"),
      live.slice(1).map((id) => commandHostKey(hostId, id)).sort());
    assert.equal(keys(w, "cmdtime:").length, 3);
    const { body } = await read(w, live[0]);
    assert.deepEqual([body.state, body.outcome], ["finished", "failed"]);
    // A repeated post changes nothing.
    assert.equal((await finish(w, key, live[0])).status, 200);
  });

  it("are removed when a host is revoked, and its pending ones end", async () => {
    const w = worker();
    const key = await runnerHost(w);
    await crowded(w);
    await call(w, "/hosts/self", { method: "DELETE", token: key });
    assert.deepEqual(keys(w, "cmd:"), live.map((id) => commandKey(id)).sort());
    assert.deepEqual(keys(w, "cmdhost:"), []);
    assert.equal(keys(w, "cmdtime:").length, 3);
    for (const id of live) {
      const { body } = await read(w, id);
      assert.deepEqual([body.state, body.outcome, body.result],
        ["finished", "failed", { state: "failed", code: "HOST_REVOKED" }]);
    }
  });

  it("are found beside the commands of other hosts, which a revoke leaves", async () => {
    const w = worker();
    const key = await runnerHost(w);
    await crowded(w);
    const other = uuid(300);
    await seed((k, v) => w.storage.put(k, v),
      commandRecord(other, "100:other", "pending", w.deps.clock.now - 10), true);
    await call(w, "/hosts/self", { method: "DELETE", token: key });
    assert.equal((await read(w, other)).body.state, "pending");
    assert.deepEqual(keys(w, "cmdhost:"), [commandHostKey("100:other", other)]);
  });

  it("are indexed once when an older build stored them", async () => {
    const w = worker();
    const key = await runnerHost(w);
    const put = (k: string, v: unknown) => w.storage.put(k, v);
    w.deps.clock.now = 10 * day;
    const now = w.deps.clock.now;
    await seed(put, commandRecord(uuid(1), hostId, "pending", now - 2 * day), false);
    await seed(put, commandRecord(uuid(2), hostId, "pending", now - 1000), false);
    await seed(put, commandRecord(uuid(3), "100:other", "pending", now - 1000), false);
    // The first command request deletes the expired one and enters the others.
    assert.equal((await read(w, uuid(2))).body.state, "pending");
    assert.deepEqual(keys(w, "cmd:"), [commandKey(uuid(2)), commandKey(uuid(3))]);
    assert.deepEqual(keys(w, "cmdhost:"),
      [commandHostKey(hostId, uuid(2)), commandHostKey("100:other", uuid(3))]);
    assert.equal(w.state.storage.data.get(commandsIndexedKey), true);
    // A pending one is still settled by its host's revoke, and another is removed
    // once it is 24 hours old.
    await call(w, "/hosts/self", { method: "DELETE", token: key });
    assert.equal((await read(w, uuid(2))).body.outcome, "failed");
    w.deps.clock.now += day;
    assert.equal((await read(w, uuid(3))).body.code, "COMMAND_NOT_FOUND");
    assert.deepEqual(keys(w, "cmd"), []);
  });

  it("skip an entry whose command is missing or finished, and remove it", async () => {
    const w = worker();
    const key = await runnerHost(w);
    const put = (k: string, v: unknown) => w.storage.put(k, v);
    await w.storage.put(commandsIndexedKey, true);
    await seed(put, commandRecord(uuid(1), hostId, "done", w.deps.clock.now), true);
    await put(commandHostKey(hostId, uuid(1)), true);
    await put(commandHostKey(hostId, uuid(2)), true);
    const answer = await call(w, "/hosts/self", { method: "DELETE", token: key });
    assert.equal(answer.status, 200);
    assert.deepEqual(keys(w, "cmdhost:"), []);
    assert.equal((await read(w, uuid(1))).body.state, "finished");
  });
});
