// The rows a request reads stay within the ceilings `README.md` states under "Rows read"
// and do not grow with the installation's history or with other installations. Each
// request goes through the Worker's entry to a namespace holding one object for each
// installation, so a read of any other installation is counted. Each route and event
// runs on a cold instance in two worlds: (a) a small installation, and
// (b) the same live work beside a long history of its own and 50 other installations.
// A listing of a whole kind of keys reads the extra rows of (b) and fails here.
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import type { WorkerEnv } from "./config.ts";
import { fileReply } from "./drive-worker.test.ts";
import { FakeGitHub, token as initToken } from "./fake-init.test.ts";
import "./fake-cloudflare.test.ts";
import {
  appConfig,
  fakeDeps,
  FakeSocket,
  fakeSockets,
  FakeState,
  installationRoutes,
  ownerId,
  type Reply,
  request,
  writableRepo,
} from "./fake-worker.test.ts";
import { hashKey } from "./hosts.ts";
import {
  alertKey,
  codeKey,
  commandHostKey,
  commandKey,
  commandsIndexedKey,
  commandTimeKey,
  countedKey,
  countKey,
  diagKey,
  diagUserKey,
  dueKey,
  hostKey,
  jobKey,
  keyIndex,
  limitKey,
  recordKey,
  repoKey,
  seqKey,
  stopKey,
  totalKey,
  userRepoKey,
} from "./keys.ts";
import type { CommandRecord } from "./host-commands.ts";
import type { Job, JobRecord } from "./queue.ts";
import { chunkSize } from "./record-chunks.ts";
import { installationState } from "./removal.ts";
import { route } from "./routes.ts";
import { Service } from "./service.ts";
import { usageRoute } from "./usage-store.ts";
import { Usage } from "./usage.ts";

const { default: worker } = await import("./index.ts");

let logMock: ReturnType<typeof mock.method>;
beforeEach(() => {
  logMock = mock.method(console, "log", () => {});
});
afterEach(() => logMock.mock.restore());

const now = 200_000_000;
const hour = 60 * 60 * 1000;
const admin = { id: ownerId, login: "acme", host: `${ownerId}:laptop`, key: "key-admin" };
const member = { id: 2, login: "bob", host: "2:desk", key: "key-member" };
type Caller = typeof admin;

const runningId = "00000000-0000-4000-8000-000000000001";
const stageId = "00000000-0000-4000-8000-000000000002";

type Data = Array<[string, unknown]>;

function registration(repo: string, user: { id: number; login: string }): Data {
  const value = { repo, userId: user.id, by: user.login, at: 1 };
  return [[repoKey(repo, user.id), value], [userRepoKey(user.id, repo), value]];
}

async function registeredHost(userId: number, name: string, key: string): Promise<Data> {
  const id = `${userId}:${name}`;
  const keyHash = await hashKey(key);
  const host = { id, userId, login: `u${userId}`, name, keyHash, createdAt: 1 };
  return [[hostKey(id), host], [keyIndex(keyHash), id]];
}

/** A registered repository whose limit was read just now, perhaps with a problem. */
function limit(repo: string, users: number[], problem: boolean): Data {
  const setting = problem ? { problem: "CONFIG_NOT_JSON" } : { minutes: 60 };
  const dueAt = now + hour;
  const found = { repo, code: "CONFIG_NOT_JSON" };
  const diagnosed: Data = problem
    ? [[diagKey(repo), found],
        ...users.map((id): [string, unknown] => [diagUserKey(id, repo), found])]
    : [];
  return [
    [limitKey(repo), { attemptedAt: now, readAt: now, setting, dueAt }],
    [dueKey(dueAt, repo), repo],
    ...diagnosed,
  ];
}

function job(id: string, seq: number, extra: Partial<Job>): [string, Job] {
  const base: Job = {
    id, seq, queuedAt: 1, repo: "acme/app", subject: { issue: seq }, stage: "shape",
    writers: [], unconditional: true,
  };
  return [jobKey(id), { ...base, ...extra }];
}

function record(endedAt: number, user: number, id: string): [string, JobRecord] {
  const value: JobRecord = {
    repo: "acme/app", issue: 1, stage: "route", host: "laptop", user,
    startedAt: endedAt, endedAt, result: "done",
  };
  return [recordKey(value, id), value];
}

/** Records of one day as a chunk holds them, under the key of the first. */
function chunk(records: Array<[string, JobRecord]>): [string, unknown] {
  return [records[0][0], { records: records.map(([, value]) => value) }];
}

/** The records of a longer time, stored in chunks as the Worker stores them. */
function chunked(from: number, count: number, user: (i: number) => number): Data {
  const made = Array.from({ length: count },
    (_, i) => record(from - 10 * i, user(i), `chunked${i}`));
  made.sort(([a], [b]) => (a < b ? -1 : 1));
  const data: Data = [];
  for (let i = 0; i < made.length; i += chunkSize) {
    data.push(chunk(made.slice(i, i + chunkSize)));
  }
  return data;
}

const commandIds = { [admin.id]: "10000000-0000-4000-8000-000000000001",
  [member.id]: "10000000-0000-4000-8000-000000000002" } as Record<number, string>;

/** A command record with its entries, as issuing one leaves them. */
function command(
  id: string,
  host: string,
  state: "pending" | "done",
  createdAt: number,
): Data {
  const [userId, name] = host.split(":");
  const value: CommandRecord = {
    id, host, name, userId: Number(userId), command: "upgrade", value: null,
    mode: "plan", lastProvider: false, createdAt, state,
    ...(state === "done" ? { doneAt: createdAt, result: { state: "done" } } : {}),
  };
  return [
    [commandKey(id), value],
    [commandTimeKey(createdAt, id), host],
    ...(state === "pending"
      ? [[commandHostKey(host, id), true] as [string, unknown]]
      : []),
  ];
}

/**
 * A registered repository due to be read since `dueAt`, as a registration leaves it.
 */
function due(repo: string, dueAt: number): Data {
  return [
    ...registration(repo, admin),
    [limitKey(repo), { dueAt }],
    [dueKey(dueAt, repo), repo],
  ];
}

/** What both worlds share: the live work, and as many rows as the bounded reads take. */
async function live(): Promise<Data> {
  const data: Data = [
    ...await registeredHost(admin.id, "laptop", admin.key),
    ...await registeredHost(member.id, "desk", member.key),
    ...registration("acme/app", admin),
    ...registration("acme/app", member),
    ...registration("acme/lib", admin),
    ...limit("acme/app", [admin.id, member.id], false),
    ...limit("acme/lib", [admin.id], true),
    job(runningId, 1, { host: admin.host, startedAt: now, provider: "claude" }),
    job(stageId, 2, {
      host: member.host, startedAt: now, stage: "verify", subject: { verify: true },
      verifyStage: { stage: "test", target: "a".repeat(40) },
    }),
    job("00000000-0000-4000-8000-000000000003", 3, { assignee: admin.id }),
    job("00000000-0000-4000-8000-000000000004", 4,
      { repo: "acme/lib", assignee: admin.id }),
    // As many due repositories as one round takes from the due index.
    ...[0, 1, 2, 3].flatMap((i) => due(`acme/due${i}`, 0)),
    [seqKey, 4],
    [stopKey(admin.host, "old"), "old"],
    ["meta:bot", { slug: "nibfin-acme", login: "nibfin-acme[bot]", id: 7 }],
    [commandsIndexedKey, true],
    ...command(commandIds[admin.id], admin.host, "pending", now - hour),
    ...command(commandIds[member.id], member.host, "pending", now - hour),
  ];
  // As many records and codes as one request looks at to remove old ones.
  for (let i = 0; i < 8; i += 1) {
    data.push(record(now - 1000 - i, i % 2 === 0 ? admin.id : member.id, `new${i}`));
  }
  for (let i = 0; i < 16; i += 1) {
    const value = { userId: admin.id, login: admin.login, expiresAt: now + hour };
    data.push([codeKey(`m${String(i).padStart(2, "0")}`), value]);
  }
  return data;
}

/** History, and data no measured request is about. */
async function history(): Promise<Data> {
  const data: Data = [];
  for (let i = 0; i < 300; i += 1) {
    data.push(record(now - 48 * hour - i, admin.id, `old${i}`));
  }
  for (let i = 0; i < 40; i += 1) {
    const user = [admin, member, { id: 3, login: "cat" }][i % 3];
    data.push(...await registeredHost(user.id, `spare${i}`, `spare-key-${i}`));
    const repo = `acme/idle${i}`;
    data.push(...registration(repo, user), ...limit(repo, [user.id], i % 4 === 0));
    // Due too, but for less long than the shared ones.
    data.push(...due(`acme/late${i}`, 1));
    data.push([stopKey(`${user.id}:spare${i}`, "gone"), "gone"]);
  }
  for (let i = 0; i < 100; i += 1) {
    const value = { userId: admin.id, login: admin.login, expiresAt: 1 };
    data.push([codeKey(`z${i}`), value]);
  }
  // Many jobs ended within the last 24 hours, whose records are chunks, for both users.
  data.push(...chunked(now - 2000, recentJobs,
    (i) => (i % 2 === 0 ? admin.id : member.id)));
  // Many live commands of several hosts, pending and done.
  const hosts = [admin.host, member.host, ...Array.from({ length: 40 },
    (_, i) => `${[admin, member, { id: 3 }][i % 3].id}:spare${i}`)];
  for (let i = 0; i < 300; i += 1) {
    const id = `20000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
    data.push(...command(id, hosts[i % hosts.length], i % 2 === 0 ? "pending" : "done",
      now - hour - i));
  }
  return data;
}

const callers = [admin, member];

interface World {
  data: Data;
  /** Other installations' data, none of which a request may read. */
  others: Data[];
}

async function worlds(): Promise<{ small: World; large: World }> {
  const shared = await live();
  const extra = await history();
  const other = [...shared, ...extra];
  return {
    small: { data: shared, others: [] },
    large: {
      data: [...shared, ...extra],
      others: Array.from({ length: 50 }, () => other),
    },
  };
}

/** The installation as a cold instance finds it, with its hosts' sockets attached. */
function stateOf(data: Data): FakeState {
  const state = new FakeState();
  for (const [key, value] of data) {
    state.storage.data.set(key, value);
  }
  for (const caller of callers) {
    const socket = new FakeSocket();
    socket.serializeAttachment({
      hostId: caller.host, userId: caller.id, slots: [["claude", 2]],
      verification: 1, helloAt: now,
    });
    state.acceptWebSocket(socket, [caller.host]);
  }
  return state;
}

function routes(caller: Caller): Record<string, Reply> {
  return {
    ...installationRoutes(),
    "GET /user": { status: 200, body: { id: caller.id, login: caller.login } },
    "GET /repos/acme/app/installation":
      { status: 200, body: { id: 42, app_slug: "nibfin-acme" } },
    "POST /app/installations/42/access_tokens":
      { status: 201, body: { token: "ghs_x", expires_at: "2026-11-30T10:00:00Z" } },
    "GET /installation/repositories": {
      status: 200,
      body: { total_count: 1, repositories: [{ full_name: "acme/app" }] },
    },
    "GET /repos/acme/app/contents/.nibfin/settings.json": fileReply("{}"),
  };
}

const writable = writableRepo();

/** Every repository may be registered, and none has a `.nibfin/settings.json`. */
const otherwise = (key: string): Reply | undefined =>
  key.endsWith("/contents/.nibfin/settings.json") ? { status: 404 } : writable(key);

/** The installation measured; the others of a world are 1000 and up. */
const measured = 42;

/**
 * The Worker's `QUEUE` namespace over a world: an object with its own storage for each
 * installation, and one count of the rows read from each.
 */
function namespace(world: World, deps: ReturnType<typeof fakeDeps>) {
  const states = new Map([[measured, stateOf(world.data)]]);
  world.others.forEach((data, i) => states.set(1000 + i, stateOf(data)));
  const read = new Map<number, number>();
  const services = new Map<number, Service>();
  for (const [id, state] of states) {
    state.storage.onRead = (rows) => read.set(id, (read.get(id) ?? 0) + rows);
    services.set(id,
      new Service(installationState(state), appConfig, deps, fakeSockets()));
  }
  /** The installations the entry sent a request to. */
  const asked: number[] = [];
  const usage = new Usage(() => Promise.resolve(new Response()));
  const env: WorkerEnv = {
    QUEUE: {
      idFromName: (name) => Number(name.replace("installation:", "")),
      get: (id) => ({
        fetch: async (sent) => {
          asked.push(id as number);
          const service = services.get(id as number);
          assert.ok(service, `no installation ${String(id)}`);
          // A cold instance's own view, as the object's counting starts with one.
          const { storage } = installationState(states.get(id as number)!);
          try {
            return await route(service, sent);
          } finally {
            await usage.later(storage, id as number, deps.now());
          }
        },
      }),
    },
    NIBFIN_APP_CLIENT_ID: appConfig.clientId,
    NIBFIN_APP_PRIVATE_KEY: appConfig.privateKey,
    NIBFIN_WEBHOOK_SECRET: appConfig.webhookSecret,
    NIBFIN_LIVE_INSTALLATION: String(measured),
  };
  const idle = () => Promise.all([...states.values()].map((each) => each.idle()));
  const state = states.get(measured)!;
  const service = services.get(measured)!;
  return { env, state, service, read, asked, idle };
}

/** Sends `sent` to the Worker's entry, which asks GitHub through the global `fetch`. */
async function enter(
  env: WorkerEnv,
  deps: ReturnType<typeof fakeDeps>,
  sent: Request,
): Promise<Response> {
  const fetchMock = mock.method(globalThis, "fetch", deps.fetch);
  try {
    return await worker.fetch(sent, env);
  } finally {
    fetchMock.mock.restore();
  }
}

interface Run {
  /** A request through the Worker's entry. */
  fetch: (sent: Request) => Promise<Response>;
  /** The measured installation's object, for its socket events. */
  service: Service;
  state: FakeState;
  caller: Caller;
}

type Event = (run: Run) => Promise<unknown>;

const path = (end: string) => `/installations/42${end}`;

const ok = (event: (run: Run) => Request): Event => async (run) => {
  const answer = await run.fetch(event(run));
  assert.ok(answer.status < 300, `${answer.status} ${await answer.text()}`);
};

const asUser = (method: string, end: string, json?: unknown): Event =>
  ok(() => request(path(end), { method, token: "ghu_x", json }));

const asHost = (method: string, end: string, json?: unknown): Event =>
  ok(({ caller }) => request(path(end), {
    method, token: caller.key, json, headers: { upgrade: "websocket" },
  }));

const delivery = (event: string, payload: object): Event => ok(() => {
  const body = JSON.stringify({ ...payload, installation: { id: measured } });
  const signature = createHmac("sha256", appConfig.webhookSecret)
    .update(body).digest("hex");
  const headers = {
    "x-github-event": event, "x-hub-signature-256": `sha256=${signature}`,
  };
  return request("/webhook", { method: "POST", headers, body });
});

const repository = { full_name: "acme/app", default_branch: "main" };
const socketOf = (run: Run) => run.state.getWebSockets(run.caller.host)[0];

/** What the answer itself lists or is built from, in rows, in a world. */
interface Listed {
  /** Hosts: the caller's own, and for the admin every one. */
  hosts: number;
  ownHosts: number;
  /** The caller's registrations. */
  registrations: number;
  /** Every user's registrations. */
  allRegistrations: number;
  /** Diagnostics shown: for the admin 2 rows each, for a member 1. */
  diagnostics: number;
  /**
   * The rows the job records of the last 24 hours take beyond the single records that
   * older builds stored: the chunks of them, and one more for a day boundary; and the
   * one entry before the window.
   */
  chunks: number;
  /** The caller's host's pending commands. */
  pending: number;
}

function listedIn(data: Data, caller: Caller): Listed {
  const keys = data.map(([key]) => key);
  const count = (prefix: string) => keys.filter((key) => key.startsWith(prefix)).length;
  const isAdmin = caller === admin;
  const chunkRecords = data.filter(([key, value]) => key.startsWith("rec:") &&
    "records" in (value as object)).flatMap(([, value]) =>
    (value as { records: JobRecord[] }).records);
  const older = data.some(([key]) => key.startsWith("rec:") &&
    Number(key.slice(4, 19)) < now - 24 * hour);
  return {
    chunks: (chunkRecords.length > 0
      ? Math.ceil(chunkRecords.length / chunkSize) + 2
      : 0) + (older ? 1 : 0),
    pending: count(`cmdhost:${caller.host}:`),
    hosts: count(isAdmin ? "host:" : `host:${caller.id}:`),
    ownHosts: count(`host:${caller.id}:`),
    registrations: count(`reg:${caller.id}:`),
    allRegistrations: count("repo:"),
    diagnostics: isAdmin ? 2 * count("diag:") : count(`diagu:${caller.id}:`),
  };
}

/** The variables of the README's formulas. */
const jobs = 4;
const connected = 2;
const registrantsOfJobs = 3;
const recentRecords = 8;
/** The job records of the last 24 hours that only the large world has, in chunks. */
const recentJobs = 300;
/** The stop notices of the asking host. */
const stops = 1;

/** The last counted day (`meta:counted`), which every request reads on top. */
const marker = 1;

/** `meta:commands-indexed`, which every command request and revoke reads. */
const commandsMarker = 1;

/** The README's ceiling of an event that moves the queue on, `Q`. */
const queue = 3 * jobs + 2 * connected + 2 * registrantsOfJobs + 40;

interface Case {
  name: string;
  event: Event;
  /** The rows the answer lists or is built from. */
  lists?: (listed: Listed) => number;
  ceiling: (listed: Listed) => number;
  as?: Caller[];
}

const moving = (name: string, event: Event, as?: Caller[]): Case =>
  ({ name, event, ceiling: () => queue, as });

const cases: Case[] = [
  moving("issues", delivery("issues", {
    action: "labeled", repository, label: { name: "scope" }, sender: { login: "x" },
    issue: { number: 9, assignees: [{ id: ownerId }], labels: [{ name: "scope" }] },
  }), [admin]),
  moving("pull_request_review", delivery("pull_request_review", {
    action: "submitted", repository, sender: { login: "x" },
    review: { state: "approved" },
    pull_request: { head: { ref: "nibfin/issue-1", repo: repository } },
  }), [admin]),
  moving("workflow_run", delivery("workflow_run", {
    action: "completed", repository, sender: { login: "x" },
    workflow_run: {
      head_branch: "nibfin/issue-1", head_sha: "b".repeat(40), event: "push",
    },
  }), [admin]),
  moving("check_suite", delivery("check_suite", {
    action: "completed", repository, check_suite: { head_branch: "nibfin/issue-1" },
  }), [admin]),
  moving("status", delivery("status", {
    repository, sha: "b".repeat(40), state: "success",
  }), [admin]),
  moving("push", delivery("push", {
    repository, ref: "refs/heads/main", after: "c".repeat(40),
  }), [admin]),
  moving("ping", delivery("ping", {}), [admin]),
  moving("suspend", delivery("installation", { action: "suspend" }), [admin]),
  moving("unsuspend", delivery("installation", { action: "unsuspend" }), [admin]),
  moving("deleted", delivery("installation", { action: "deleted" }), [admin]),
  moving("repositories removed", delivery("installation_repositories", {
    action: "removed", repositories_removed: [{ full_name: "acme/lib" }],
  }), [admin]),
  moving("POST /jobs",
    asHost("POST", "/jobs", { repo: "acme/app", issue: 9, stage: "finish" })),
  {
    // The queue part, and the newest chunk, which the job's record is added to.
    name: "done",
    event: (run) => asHost("POST",
      `/jobs/${run.caller === admin ? runningId : stageId}/done`,
      { result: "done" })(run),
    ceiling: () => queue + 1,
  },
  {
    name: "token",
    event: (run) => asHost("POST",
      `/jobs/${run.caller === admin ? runningId : stageId}/token`)(run),
    lists: ({ registrations }) => registrations,
    ceiling: ({ registrations }) => queue + registrations,
  },
  {
    name: "hello",
    event: (run) => run.service.message(socketOf(run),
      JSON.stringify({ type: "hello", slots: { claude: 2 }, verification: 1 })),
    ceiling: () => queue + stops,
  },
  moving("invalid message", (run) => run.service.message(socketOf(run), "{}")),
  moving("close", (run) => run.service.closed(socketOf(run))),
  moving("connect", asHost("GET", "/hosts/connect")),
  {
    // Only the revoked host's pending commands are read, 2 rows each, and the marker.
    name: "revoke self",
    event: asHost("DELETE", "/hosts/self"),
    lists: ({ pending }) => 2 * pending,
    ceiling: ({ pending }) => queue + stops + 2 * pending + commandsMarker,
  },
  {
    name: "revoke by user",
    event: (run) => asUser("DELETE",
      `/hosts/${run.caller.id}/${run.caller === admin ? "laptop" : "desk"}`)(run),
    lists: ({ pending }) => 2 * pending,
    ceiling: ({ pending }) => queue + stops + 2 * pending + commandsMarker,
  },
  {
    // The marker and the one record, whatever number of commands is stored.
    name: "GET /commands/{id}",
    event: (run) => asUser("GET", `/commands/${commandIds[run.caller.id]}`)(run),
    ceiling: () => commandsMarker + 1,
  },
  {
    // A command whose pickup is judged also reads its host's pending ones, 2 rows each.
    name: "GET /commands/{id} awaiting its pickup",
    event: (run) => {
      const key = commandKey(commandIds[run.caller.id]);
      const record = run.state.storage.data.get(key) as CommandRecord;
      run.state.storage.data.set(key, { ...record, reportsStarts: true });
      return asUser("GET", `/commands/${commandIds[run.caller.id]}`)(run);
    },
    lists: ({ pending }) => 2 * pending,
    ceiling: ({ pending }) => commandsMarker + 1 + 2 * pending,
  },
  {
    // The host's key and record, the marker and the one record, and the host's pending
    // commands, 2 rows each.
    name: "command done",
    event: (run) => asHost("POST", `/hosts/commands/${commandIds[run.caller.id]}/done`,
      { result: { state: "done" } })(run),
    lists: ({ pending }) => 2 * pending,
    ceiling: ({ pending }) => 2 + commandsMarker + 1 + 2 * pending,
  },
  {
    // The host's key and record, the marker and the one record.
    name: "command started",
    event: (run) => asHost("POST",
      `/hosts/commands/${commandIds[run.caller.id]}/started`,
      { started_at: "2026-12-21T04:05:06Z" })(run),
    ceiling: () => 2 + commandsMarker + 1,
  },
  {
    name: "POST /hosts/{user_id}/{name}/commands",
    event: (run) => {
      // A runner is what takes commands, and the sockets of these worlds declare none.
      const socket = socketOf(run);
      socket.serializeAttachment({
        ...(socket.deserializeAttachment() as object),
        runner: { version: "1.0.0" }, station: { jobs: 1, providers: ["claude"] },
      });
      return asUser("POST",
        `/hosts/${run.caller.id}/${run.caller === admin ? "laptop" : "desk"}/commands`,
        { command: "upgrade", value: null, mode: "plan" })(run);
    },
    ceiling: () => queue + commandsMarker + 1,
  },

  {
    name: "status",
    event: asHost("GET", "/status"),
    lists: ({ hosts, diagnostics, chunks }) => hosts + diagnostics + chunks,
    ceiling: ({ hosts, diagnostics, chunks }) =>
      queue + recentRecords + 8 + hosts + diagnostics + chunks,
  },
  {
    name: "status with a user token",
    event: asUser("GET", "/status"),
    lists: ({ hosts, diagnostics, chunks }) => hosts + diagnostics + chunks,
    ceiling: ({ hosts, diagnostics, chunks }) =>
      queue + recentRecords + 8 + hosts + diagnostics + chunks,
  },
  {
    name: "live",
    // The entry asks the Owner's installation and answers 200 also without it.
    event: async (run) => {
      const answer = await run.fetch(request("/live"));
      assert.ok("hosts" in (await answer.json() as object));
    },
    // The Owner's own hosts, counted in the summary.
    lists: ({ ownHosts }) => ownHosts,
    ceiling: ({ ownHosts }) => queue + ownHosts,
    as: [admin],
  },
  {
    // Sent by the entry alone, for `GET /installations` and the MCP tools.
    name: "GET /mine",
    event: ({ service, caller }) => service.mine(caller.id),
    lists: ({ registrations, ownHosts }) => registrations + ownHosts,
    ceiling: ({ registrations, ownHosts }) => registrations + ownHosts,
  },
  {
    name: "GET /mine for the admin",
    event: ({ service, caller }) => service.mine(caller.id, true),
    lists: ({ allRegistrations, ownHosts }) => allRegistrations + ownHosts,
    ceiling: ({ allRegistrations, ownHosts }) => allRegistrations + ownHosts,
    as: [admin],
  },
  {
    name: "GET /hosts",
    event: asUser("GET", "/hosts"),
    lists: ({ hosts }) => hosts,
    ceiling: ({ hosts }) => connected + hosts,
  },
  {
    name: "GET /repos",
    event: asUser("GET", "/repos"),
    lists: ({ registrations }) => registrations,
    ceiling: ({ registrations }) => registrations,
  },
  moving("POST /hosts", asUser("POST", "/hosts", { name: "new" })),
  moving("POST /hosts with a code", async (run) => {
    const code = "nibfinreg_x";
    run.state.storage.data.set(codeKey(await hashKey(code)),
      { userId: ownerId, login: "acme", expiresAt: now + hour });
    await asUser("POST", "/hosts", { name: "hosted", code })(run);
  }, [admin]),
  {
    name: "POST /hosts/codes",
    event: asUser("POST", "/hosts/codes"),
    // The codes one request looks at to remove expired ones.
    ceiling: () => 16,
    as: [admin],
  },
  moving("PUT /repos", asUser("PUT", "/repos/acme/app")),
  moving("DELETE /repos", asUser("DELETE", "/repos/acme/app")),
];

/** The rows `event` reads on a cold instance of `world`, its background work included. */
async function rowsRead(world: World, event: Event, caller: Caller): Promise<number> {
  const deps = fakeDeps(routes(caller), now, otherwise);
  const { env, state, service, read, asked, idle } = namespace(world, deps);
  const fetch = (sent: Request) => enter(env, deps, sent);
  await event({ fetch, service, state, caller });
  await idle();
  assert.deepEqual(asked.filter((id) => id !== measured), []);
  assert.deepEqual([...read.keys()].filter((id) => id !== measured), []);
  return read.get(measured) ?? 0;
}

describe("the rows a request reads", () => {
  for (const { name, event, lists, ceiling, as = callers } of cases) {
    for (const caller of as) {
      const who = caller === admin ? "admin" : "member";
      it(`stay within the ceiling: ${name} (${who})`, async () => {
        const { small, large } = await worlds();
        const listed = [small, large].map(({ data }) => listedIn(data, caller));
        const read = [
          await rowsRead(small, event, caller),
          await rowsRead(large, event, caller),
        ];
        const seen = `read ${read.join(" and ")}`;
        assert.ok(read[0] <= ceiling(listed[0]) + marker, `${seen}, small`);
        assert.ok(read[1] <= ceiling(listed[1]) + marker, `${seen}, large`);
        const grown = lists === undefined ? 0 : lists(listed[1]) - lists(listed[0]);
        assert.ok(read[1] - read[0] <= grown, `${seen}, grown by more than ${grown}`);
      });
    }
  }

  it("of a webhook with alerts waiting to be filed add the waiting ones", async () => {
    const alerts = [1, 2, 3].map((number): [string, unknown] => [
      alertKey("acme/app", number, "none"),
      { repo: "acme/app", at: now, number, commit: null },
    ]);
    const { small, large } = await worlds();
    const read = [];
    for (const world of [small, large]) {
      const found = { ...world, data: [...world.data, ...alerts] };
      read.push(await rowsRead(found, delivery("ping", { repository }), admin));
    }
    const seen = `read ${read.join(" and ")}`;
    assert.ok(read.every((rows) => rows <= queue + alerts.length + marker), seen);
  });

  it("of /installations are the caller's own where they reach", async () => {
    for (const caller of callers) {
      const { small, large } = await worlds();
      const read = [];
      for (const world of [small, large]) {
        const account = { id: ownerId, login: "acme", type: "User" };
        const deps = fakeDeps({
          ...routes(caller),
          // The caller reaches the measured installation and none of the others.
          "GET /user/installations": {
            status: 200,
            body: { total_count: 1, installations: [{ id: measured, account }] },
          },
        }, now);
        const found = namespace(world, deps);
        const answer = await enter(
          found.env, deps, request("/installations", { token: "ghu_x" }));
        assert.equal(answer.status, 200);
        await found.idle();
        assert.deepEqual(found.asked, [measured]);
        assert.deepEqual([...found.read.keys()], [measured]);
        read.push(found.read.get(measured));
      }
      const listed = [small, large].map(({ data }) => {
        const keys = data.map(([key]) => key);
        return keys.filter((key) => key.startsWith(`reg:${caller.id}:`) ||
          key.startsWith(`host:${caller.id}:`)).length;
      });
      assert.deepEqual(read, listed.map((rows) => rows + marker));
    }
  });
});

describe("the rows of expired commands", () => {
  const expired = 30;

  /** The commands that expired since the last command request, in several states. */
  async function withExpired(): Promise<World> {
    const { small } = await worlds();
    const hosts = [admin.host, member.host, "3:spare0"];
    const old = Array.from({ length: expired }, (_, i) => command(
      `40000000-0000-4000-8000-${String(i).padStart(12, "0")}`, hosts[i % hosts.length],
      i % 2 === 0 ? "pending" : "done", now - 25 * hour - i));
    return { data: [...small.data, ...old.flat()], others: [] };
  }

  const get: Event = (run) =>
    asUser("GET", `/commands/${commandIds[run.caller.id]}`)(run);
  const requests: Array<[string, Event, Event]> = [
    ["GET /commands/{id}", get, get],
    ["revoke self", asHost("DELETE", "/hosts/self"), get],
  ];

  for (const [name, event, followUp] of requests) {
    it(`are read once each by ${name}, and not again by the next request`, async () => {
      const world = await withExpired();
      const caller = admin;
      const deps = fakeDeps(routes(caller), now, otherwise);
      const first = namespace(world, deps);
      await event({
        fetch: (sent) => enter(first.env, deps, sent),
        service: first.service, state: first.state, caller,
      });
      await first.idle();
      const once = first.read.get(measured) ?? 0;
      const next: World = { data: [...first.state.storage.data], others: [] };
      const again = await rowsRead(next, followUp, caller);
      const { small } = await worlds();
      const plain = await rowsRead(small, event, caller);
      const plainAgain = await rowsRead(small, followUp, caller);
      // The expired ones are read once, on top of what the request reads anyway.
      assert.ok(once <= plain + expired, `read ${once}, then ${again}, beside ${plain}`);
      assert.ok(once >= plain + expired - 2, `read ${once} beside ${plain}`);
      assert.ok(again <= plainAgain, `read ${once}, then ${again}, beside ${plainAgain}`);
      assert.deepEqual([...first.state.storage.data.keys()].filter((key) =>
        key.startsWith("cmdtime:") && Number(key.slice(8, 23)) < now - 24 * hour), []);
    });
  }
});

describe("the rows the init routes read", () => {
  // A repository nobody registered yet, so that apply registers it.
  const repo = "acme/fresh";

  async function init(world: World, caller: Caller, steps: string[]) {
    const github = new FakeGitHub();
    github.repo = repo;
    github.login = caller.login;
    const base = fakeDeps(routes(caller), now, otherwise);
    const deps = { ...base, fetch: github.fetch };
    const found = namespace(world, deps);
    const rows: number[] = [];
    let hash: unknown;
    for (const step of steps) {
      found.read.clear();
      const answer = await enter(found.env, deps, request(
        path(`/repos/${repo}/init/${step}`),
        { method: "POST", token: initToken, json: { hash } },
      ));
      const body = await answer.json() as { hash?: unknown; state?: string };
      assert.equal(answer.status, 200, JSON.stringify(body));
      hash = body.hash;
      await found.idle();
      assert.deepEqual([...found.read.keys()].filter((id) => id !== measured), []);
      assert.deepEqual(found.asked.filter((id) => id !== measured), []);
      rows.push(found.read.get(measured) ?? 0);
    }
    return rows;
  }

  for (const caller of callers) {
    it(`stay with the caller's registration and hosts (${caller.login})`, async () => {
      const { small, large } = await worlds();
      const [plan, apply] = await init(small, caller, ["plan", "apply"]);
      const [planBig, applyBig] = await init(large, caller, ["plan", "apply"]);
      const listed = [small, large].map(({ data }) => listedIn(data, caller));
      for (const [i, rows] of [[plan, listed[0]], [planBig, listed[1]]] as const) {
        assert.ok(i <= 1 + rows.ownHosts + rows.registrations + marker,
          `plan read ${i}`);
      }
      assert.ok(planBig - plan <= listed[1].ownHosts - listed[0].ownHosts +
        listed[1].registrations - listed[0].registrations,
      `plan grew ${plan}, ${planBig}`);
      // Apply registers the repository: the queue part and the caller's hosts.
      const most = (rows: Listed) =>
        queue + rows.ownHosts + rows.registrations + 1 + marker;
      assert.ok(apply <= most(listed[0]), `apply read ${apply}`);
      assert.ok(applyBig <= most(listed[1]), `apply read ${applyBig}`);
      assert.ok(applyBig - apply <= listed[1].ownHosts - listed[0].ownHosts +
        listed[1].registrations - listed[0].registrations,
      `apply grew ${apply}, ${applyBig}`);
    });
  }
});

describe("the rows counting usage reads", () => {
  const day = 24 * hour;
  const at = Date.parse("2026-12-10T10:00:00Z");
  const date = (ago: number) => new Date(at - ago * day).toISOString().slice(0, 10);
  const count = {
    jobs: 1, stages: { route: 1 }, succeeded: 1, failed: 0, repos: 1, hosts: 1,
  };

  it("are the marker and the chunks of the uncounted day", async () => {
    const { large } = await worlds();
    // 300 records of yesterday, in chunks, and 300 single ones of days before.
    const yesterday = chunked(at - day, 300, () => admin.id);
    const older = Array.from({ length: 300 },
      (_, i) => record(at - 3 * day - i, admin.id, `older${i}`));
    const state = stateOf(
      [...large.data, ...yesterday, ...older, [countedKey, date(2)]]);
    const sent: string[] = [];
    let failing = 2;
    const usage = new Usage((_, on) => {
      sent.push(on);
      return Promise.resolve(new Response("", { status: failing-- > 0 ? 503 : 200 }));
    });
    const { storage } = installationState(state);
    const reads: number[] = [];
    // The send fails twice; each request counts the day again, from its chunks.
    for (let i = 0; i < 4; i += 1) {
      state.storage.rows.read = 0;
      await usage.later(storage, measured, at);
      reads.push(state.storage.rows.read);
    }
    assert.deepEqual(sent, [date(1), date(1), date(1)]);
    const chunks = yesterday.length;
    // The marker, the day's first entry and its chunks, in the first of the attempts.
    assert.ok(Math.max(...reads) <= 2 + chunks + 1, `read ${reads.join(", ")}`);
    assert.ok(chunks < 10, `${chunks} chunks`);
  });

  it("are a few for each day stored, and those of the range read", async () => {
    const state = new FakeState();
    const { data, rows } = state.storage;
    for (let i = 1; i <= 100; i += 1) {
      data.set(countKey(date(i), 1), count);
      data.set(totalKey(date(i)), count);
    }
    data.set("meta:expired", date(401));
    data.set(countKey(date(400), 1), count);
    data.set(countKey(date(400), 2), count);
    const body = JSON.stringify({ installation: 3, day: date(1), count });
    await usageRoute(state.storage,
      new Request("https://w.example/usage/days", { method: "POST", body }), at);
    // The old count, the total, the expiry marker and the two expired counts.
    assert.equal(rows.read, 5);
    rows.read = 0;
    const url = `https://w.example/usage/days?from=${date(3)}&to=${date(1)}`;
    await usageRoute(state.storage, new Request(url), at);
    assert.equal(rows.read, 3 + 4);
  });
});
