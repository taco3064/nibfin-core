// A station that says its places are shared with another account, and its whole job
// limit: what the Worker keeps of it and how every answer then shows it.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import "./fake-cloudflare.test.ts";
import {
  call,
  checkIn,
  connect,
  registerRepo,
  settingRoutes,
  type Worker,
} from "./drive-worker.test.ts";
import { call as toolCall, harness, rpc, signedIn } from "./fake-mcp.test.ts";
import { appConfig, fakeWorker, ownerId, type Reply } from "./fake-worker.test.ts";
import { HostSockets } from "./host-sockets.ts";
import { jobPrefix } from "./keys.ts";
import { liveSummary } from "./live.ts";
import type { Job } from "./queue.ts";
import { sharesPlacesOf, wholeOf } from "./station-whole.ts";
import { hostsText, ownStations } from "./views-text.ts";
import type { Status } from "./views.ts";

const { json } = await import("./http.ts");

let logMock: ReturnType<typeof mock.method>;
beforeEach(() => {
  logMock = mock.method(console, "log", () => {});
});
afterEach(() => logMock.mock.restore());

const ok = (body: unknown): Reply => ({ status: 200, body });

describe("the whole a hello declares", () => {
  it("keeps only a valid limit and flag", () => {
    assert.deepEqual(wholeOf({ jobs: 0, shared: false, account: "bo" }),
      { jobs: 0, shared: false });
    assert.deepEqual(wholeOf({ jobs: 64, shared: true }), { jobs: 64, shared: true });
    for (const bad of [
      undefined,
      null,
      5,
      {},
      { jobs: -1, shared: true },
      { jobs: 65, shared: true },
      { jobs: 1.5, shared: true },
      { jobs: "5", shared: true },
      { jobs: 5 },
      { jobs: 5, shared: "yes" },
    ]) {
      assert.equal(wholeOf(bad), undefined, JSON.stringify(bad));
    }
  });

  it("is shared when one online station says so", () => {
    const host = (sharesPlaces?: boolean, online = true) => ({ online, sharesPlaces });
    assert.deepEqual(sharesPlacesOf([host(false), host(true), host()]),
      { sharesPlaces: true });
    assert.deepEqual(sharesPlacesOf([host(false), host(true, false)]),
      { sharesPlaces: false });
    assert.deepEqual(sharesPlacesOf([host(false), host()]), {});
    assert.deepEqual(sharesPlacesOf([host(true, false)]), {});
  });
});

/** A station with 5 places, saying `whole` in its `hello`. */
async function station(whole?: unknown) {
  const w = fakeWorker({
    routes: {
      "GET /user": ok({ id: ownerId, login: "ann" }),
      ...settingRoutes(),
    },
    config: appConfig,
  });
  await registerRepo(w);
  const key = await checkIn(w);
  const declared = {
    slots: { claude: 5 },
    station: { jobs: 5, providers: ["claude"] },
  };
  const socket = await connect(w, key, declared.slots, { ...declared, whole });
  /** Says `hello` again with `next` as its whole. */
  const say = async (next?: unknown) => {
    await w.service.message(
      socket, JSON.stringify({ type: "hello", ...declared, whole: next }));
    await w.state.idle();
  };
  return { w, key, socket, say };
}

async function status(w: Worker, key: string) {
  const answer = await call(w, "/status", { token: key });
  assert.equal(answer.status, 200);
  return answer.body as unknown as Status;
}

async function live(w: Worker) {
  const jobs = [...(await w.storage.list<Job>({ prefix: jobPrefix })).values()];
  const sockets = new HostSockets(w.installation, () => w.deps.now());
  return liveSummary(w.storage, jobs, await sockets.connected(), ownerId);
}

describe("/status of a station that says its whole", () => {
  it("gives the limit and whether it is shared, until it says no more", async () => {
    const { w, key, socket, say } = await station({ jobs: 5, shared: true });
    const first = (await status(w, key)).hosts[0];
    assert.equal(first.jobLimit, 5);
    assert.equal(first.sharesPlaces, true);
    assert.deepEqual(first.shared, { total: 5, busy: 0 });
    await say({ jobs: 5, shared: false });
    assert.equal((await status(w, key)).hosts[0].sharesPlaces, false);
    for (const gone of [{ jobs: 99, shared: true }, undefined]) {
      await say({ jobs: 5, shared: true });
      await say(gone);
      const host = (await status(w, key)).hosts[0];
      assert.ok(host.online);
      assert.ok(!("jobLimit" in host) && !("sharesPlaces" in host));
    }
    assert.equal(socket.closed, undefined);
  });

  it("gives neither for an offline station, and leaves /live as it was", async () => {
    const said = await station({ jobs: 9, shared: true });
    const silent = await station();
    assert.deepEqual(await live(said.w), await live(silent.w));
    await said.w.service.closed(said.socket);
    said.socket.close(1000, "gone");
    said.socket.serializeAttachment(null);
    const host = (await status(said.w, said.key)).hosts[0];
    assert.equal(host.online, false);
    assert.ok(!("jobLimit" in host) && !("sharesPlaces" in host));
  });
});

const host = (busy: number, total: number, extra: object = {}) => ({
  name: "box",
  login: "ann",
  online: true,
  slots: { claude: total },
  verification: 0,
  shared: { total, busy },
  busy,
  ...extra,
});

const statusOf = (...hosts: Status["hosts"]): Status => ({
  hosts,
  shared: { total: 0, busy: 0 },
  verification: { total: 0, busy: 0 },
  queued: 0,
  running: 0,
  jobs: [],
  records: [],
  diagnostics: [],
});

const five = { jobLimit: 5, sharesPlaces: true };

describe("a shared station counted over two accounts", () => {
  const count = (...hosts: Status["hosts"]) =>
    ownStations(hosts.map((one) => statusOf(one)), "ann");

  it("shows 4 of 5, and 3 of 4 when one account is read", () => {
    assert.deepEqual(count(host(3, 4, five), host(1, 2, five)),
      { count: 1, total: 5, busy: 4, sharesPlaces: true });
    assert.deepEqual(count(host(3, 4, five)),
      { count: 1, total: 4, busy: 3, sharesPlaces: true });
  });

  it("never has more places than its limit, the smallest one told", () => {
    assert.deepEqual(count(host(4, 5, five), host(2, 3, five)),
      { count: 1, total: 5, busy: 6, sharesPlaces: true });
    const two = { jobLimit: 2, sharesPlaces: false };
    assert.deepEqual(count(host(3, 3, two)),
      { count: 1, total: 2, busy: 3, sharesPlaces: false });
    assert.deepEqual(count(host(1, 4, five), host(1, 4, two)),
      { count: 1, total: 2, busy: 2, sharesPlaces: true });
  });
});

const node = {
  number: 1,
  title: "T1",
  url: "https://github.com/ann/app/issues/1",
  createdAt: "2026-12-01T00:00:00Z",
  repository: { nameWithOwner: "ann/app", viewerPermission: "ADMIN" },
  labels: { nodes: [{ name: "scope" }] },
  issueDependenciesSummary: { totalBlockedBy: 0 },
  blockedBy: { nodes: [] },
};

const page = { hasNextPage: false, endCursor: "c" };

const issues = {
  view_person: { search: { issueCount: 1, pageInfo: page, nodes: [node] } },
  view_repo: {
    repository: {
      nameWithOwner: "ann/app",
      viewerPermission: "WRITE",
      issues: { totalCount: 1, pageInfo: page, nodes: [node] },
    },
  },
  view_hosts: {},
};

/** View `name` over a status of `hosts`, with one job waiting for a place. */
async function view(name: keyof typeof issues, ...hosts: Status["hosts"]) {
  const jobs = [{
    repo: "ann/app",
    issue: 1,
    stage: "deliver",
    state: "queued",
    waiting: "NO_FREE_SLOT",
  }];
  const h = harness({
    "GET /app": ok({ slug: "nibfin" }),
    "POST /graphql": ok({ data: issues[name] }),
  }, {
    42: (request) => Promise.resolve(new URL(request.url).pathname.endsWith("/mine")
      ? json(200, { repos: [], hosts: [] })
      : json(200, { ...statusOf(...hosts), jobs, queued: 1 })),
  });
  const { access } = await signedIn(h);
  const args = name === "view_repo" ? { repo: "ann/app" } : {};
  const answer = await rpc(
    h, access, toolCall("tools/call", { name, arguments: args }));
  const { result } = await answer.json() as {
    result: {
      content: Array<{ text: string }>;
      structuredContent: {
        waitingNote: string;
        hosts?: Status["hosts"];
        queue?: { sharesPlaces?: boolean };
        health?: { worker: { queue: { sharesPlaces?: boolean } } };
        summary: { stations?: object };
      };
    };
  };
  return { text: result.content[0].text, data: result.structuredContent };
}

const added = /shared with another account|shares its places/;

describe("the views of a shared station", () => {
  it("view_person says so and counts within the limit", async () => {
    const { text, data } = await view("view_person", host(3, 4, five));
    assert.match(text, /3 of 4 job slots busy\.\nSome of these places are shared with/);
    assert.match(text, /whose jobs may not all be counted here/);
    assert.deepEqual(data.summary.stations,
      { count: 1, total: 4, busy: 3, sharesPlaces: true });
    assert.match(data.waitingNote, /online station shares its places/);
    assert.match(data.waitingNote, /while a shared station works for another account/);
  });

  it("view_person notes another user's shared station too", async () => {
    const other = host(0, 1, { ...five, login: "bo", name: "rig" });
    const mine = host(1, 2, { jobLimit: 2, sharesPlaces: false });
    const { text, data } = await view("view_person", mine, other);
    assert.doesNotMatch(text, added);
    assert.match(data.waitingNote, added);
  });

  it("view_hosts and view_repo give it with the queue", async () => {
    const notShared = host(0, 1, { jobLimit: 1, sharesPlaces: false, name: "rig" });
    const hosts = await view("view_hosts", host(3, 4, five), notShared);
    assert.equal(hosts.data.hosts![0].jobLimit, 5);
    assert.equal(hosts.data.queue!.sharesPlaces, true);
    assert.match(hosts.text, /do not add these places up over accounts/);
    assert.match(hosts.data.waitingNote, added);
    const repo = await view("view_repo", host(3, 4, five), notShared);
    assert.equal(repo.data.health!.worker.queue.sharesPlaces, true);
    assert.match(repo.data.waitingNote, added);
  });

  it("say nothing of another account when no station shares", async () => {
    const alone = host(1, 2, { jobLimit: 2, sharesPlaces: false });
    for (const name of ["view_person", "view_repo", "view_hosts"] as const) {
      const { text, data } = await view(name, alone);
      assert.doesNotMatch(text, added);
      assert.doesNotMatch(data.waitingNote, /another account/);
      assert.match(data.waitingNote, /stays 0 .*`gh nibfin status`/);
    }
  });

  it("are as before for a station that has not said", async () => {
    for (const name of ["view_person", "view_repo", "view_hosts"] as const) {
      const { text, data } = await view(name, host(1, 2));
      assert.doesNotMatch(text, added);
      assert.match(data.waitingNote, /another account it also serves/);
      assert.ok(!JSON.stringify(data).includes("sharesPlaces"));
    }
  });

  it("add no line to a report without a queue", () => {
    const text = hostsText({ owner: "ann" } as Parameters<typeof hostsText>[0]);
    assert.equal(text, "Stations of ann.");
  });
});
