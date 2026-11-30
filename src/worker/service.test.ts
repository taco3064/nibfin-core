import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import {
  type FakeSocket,
  fakeWorker,
  orgConfig,
  ownerId,
  type Reply,
  request,
  userConfig,
} from "./fake-worker.test.ts";
import { failure } from "./http.ts";
import { route } from "./routes.ts";

type Worker = ReturnType<typeof fakeWorker>;

let logs: string[] = [];
let logMock: ReturnType<typeof mock.method>;

beforeEach(() => {
  logs = [];
  logMock = mock.method(console, "log", (line: string) => {
    logs.push(line);
  });
});

afterEach(() => {
  logMock.mock.restore();
});

const ghToken = "gho_OWNER_TOKEN";
const installationToken = "ghs_INSTALLATION_TOKEN";
const owner: Reply = { status: 200, body: { id: ownerId, login: "ann" } };
const tokenRoutes: Record<string, Reply> = {
  "GET /repos/acme/app/installation": {
    status: 200,
    body: { id: 42, app_slug: "nibfin-acme" },
  },
  "POST /app/installations/42/access_tokens": {
    status: 201,
    body: { token: installationToken, expires_at: "2026-11-30T10:00:00Z" },
  },
  "GET /users/nibfin-acme%5Bbot%5D": {
    status: 200,
    body: { login: "nibfin-acme[bot]", id: 7, type: "Bot" },
  },
};
const bot = { login: "nibfin-acme[bot]", id: 7 };

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const pem = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
/** A line from the middle of the App key, to look for wherever the key must not be. */
const keyLine = pem.split("\n")[5];

function worker(routes: Record<string, Reply | Reply[]> = {}, organization = false) {
  const config = { ...(organization ? orgConfig : userConfig), privateKey: pem };
  return fakeWorker({
    routes: { "GET /user": owner, ...tokenRoutes, ...routes },
    config,
  });
}

async function call(
  w: Worker,
  path: string,
  init: Parameters<typeof request>[1] = {},
): Promise<{ status: number; body: Record<string, unknown>; response: Response }> {
  let response: Response;
  try {
    response = await route(w.service, request(path, init));
  } catch (error) {
    response = failure(error);
  }
  const text = await response.text();
  const body = (text === "" ? {} : JSON.parse(text)) as Record<string, unknown>;
  return { status: response.status, body, response };
}

async function registerRepo(w: Worker, repo = "acme/app", token = ghToken) {
  return call(w, `/repos/${repo}`, { method: "PUT", token });
}

async function checkIn(w: Worker, name = "laptop", token = ghToken): Promise<string> {
  const answer = await call(w, "/hosts", { method: "POST", token, json: { name } });
  assert.equal(answer.status, 201, JSON.stringify(answer.body));
  return answer.body.key as string;
}

async function connect(
  w: Worker,
  key: string,
  slots: Record<string, number> = { claude: 1 },
): Promise<FakeSocket> {
  const answer = await call(w, "/hosts/connect", {
    token: key,
    headers: { upgrade: "websocket" },
  });
  assert.equal(answer.status, 200);
  const socket = w.state.accepted.at(-1)?.socket as FakeSocket;
  await w.service.message(socket, JSON.stringify({ type: "hello", slots }));
  return socket;
}

const issuePayload = (number: number, extra: Record<string, unknown> = {}) => ({
  action: "labeled",
  sender: { login: "ann" },
  repository: { full_name: "acme/app" },
  issue: { number, labels: [{ name: "scope" }], ...extra },
  label: { name: "scope" },
});

async function webhook(w: Worker, event: string, payload: unknown) {
  return call(w, "/webhook", {
    method: "POST",
    headers: { "x-github-event": event },
    body: JSON.stringify(payload),
  });
}

async function addJob(w: Worker, key: string, json: Record<string, unknown>) {
  return call(w, "/jobs", { method: "POST", token: key, json });
}

async function done(w: Worker, key: string, id: string, result = "done") {
  return call(w, `/jobs/${id}/done`, { method: "POST", token: key, json: { result } });
}

const jobIds = (socket: FakeSocket) => socket.messages().map((message) => message.id);

describe("worker webhooks", () => {
  it("queues one route job for a registered repository", async () => {
    const w = worker();
    await registerRepo(w);
    const answer = await webhook(w, "issues", issuePayload(5));
    assert.equal(answer.status, 202);
    assert.equal(answer.body.state, "queued");
    const queued = await call(w, "/live");
    assert.equal(queued.body.queued, 1);
  });

  it("ignores an unregistered repository and unrelated events", async () => {
    const w = worker();
    const unregistered = await webhook(w, "issues", issuePayload(5));
    assert.deepEqual(unregistered.body, {
      state: "ignored",
      code: "REPO_NOT_REGISTERED",
    });
    assert.ok(logs.some((line) => line.includes('"repo":"acme/app"')));
    await registerRepo(w);
    const changed = { ...issuePayload(5), action: "status_changed" };
    const ignored = await webhook(w, "issues", changed);
    assert.deepEqual(ignored.body, { state: "ignored", code: "EVENT_IGNORED" });
    assert.equal((await call(w, "/live")).body.queued, 0);
  });

  it("queues an Issue without an Assignee and ignores another user's Issue", async () => {
    const w = worker();
    await registerRepo(w);
    const key = await checkIn(w);
    const none = await webhook(w, "issues", issuePayload(5, { assignees: [] }));
    assert.equal(none.body.state, "queued");
    const other = await webhook(w, "issues", issuePayload(6, { assignees: [{ id: 7 }] }));
    assert.deepEqual(other.body, { state: "ignored", code: "ASSIGNEE_NOT_SERVED" });
    const socket = await connect(w, key);
    assert.deepEqual(socket.messages()[0], {
      type: "job",
      id: none.body.id,
      repo: "acme/app",
      issue: 5,
      stage: "route",
      assignee: null,
      writers: ["ann"],
      unconditional: false,
    });
  });

  it("answers 400 for a payload that is not JSON or misses a field", async () => {
    const w = worker();
    await registerRepo(w);
    const broken = await call(w, "/webhook", { method: "POST", body: "{" });
    assert.equal(broken.body.code, "WEBHOOK_PAYLOAD_INVALID");
    const missing = await webhook(w, "status", { repository: { full_name: "acme/app" } });
    assert.equal(missing.status, 400);
    assert.equal(missing.body.code, "STAGE_INPUT_INVALID");
  });
});

describe("worker delivery and ack", () => {
  it("keeps a job until the host acks it and replays it once on reconnect", async () => {
    const w = worker();
    await registerRepo(w);
    const key = await checkIn(w);
    const { body } = await webhook(w, "issues", issuePayload(5));
    const first = await connect(w, key);
    assert.deepEqual(jobIds(first), [body.id]);
    assert.equal((await call(w, "/live")).body.running, 1);
    first.closed = { code: 1006 };
    const second = await connect(w, key);
    assert.deepEqual(jobIds(second), [body.id]);
    const third = await connect(w, key);
    assert.deepEqual(jobIds(third), [body.id]);
    assert.deepEqual(jobIds(second), [body.id]);
    assert.deepEqual(second.closed, { code: 4000, reason: "HOST_RECONNECTED" });
    const acked = await done(w, key, body.id as string);
    assert.deepEqual(acked.body, { state: "done" });
    assert.deepEqual(await done(w, key, body.id as string), acked);
    const fourth = await connect(w, key);
    assert.deepEqual(fourth.sent, []);
    const live = await call(w, "/live");
    assert.equal(live.body.queued, 0);
    assert.equal(live.body.running, 0);
  });

  it("keeps jobs in arrival order while no host is online", async () => {
    const w = worker();
    await registerRepo(w);
    const key = await checkIn(w);
    const a = await webhook(w, "issues", issuePayload(1));
    const b = await webhook(w, "issues", issuePayload(2));
    const socket = await connect(w, key);
    assert.deepEqual(jobIds(socket), [a.body.id, b.body.id]);
  });

  it("leaves a failed send to the next hello", async () => {
    const w = worker();
    await registerRepo(w);
    const key = await checkIn(w);
    const socket = await connect(w, key);
    socket.failSend = true;
    const { body } = await webhook(w, "issues", issuePayload(1));
    assert.ok(logs.some((line) => line.includes("JOB_SEND_FAILED")));
    const again = await connect(w, key);
    assert.deepEqual(jobIds(again), [body.id]);
  });

  it("refuses an ack without a short result or from another host", async () => {
    const w = worker();
    await registerRepo(w);
    const key = await checkIn(w);
    const other = await checkIn(w, "desktop");
    await connect(w, key);
    const { body } = await webhook(w, "issues", issuePayload(1));
    const id = body.id as string;
    assert.equal((await done(w, key, id, "bad result")).body.code, "JOB_INVALID");
    assert.equal((await done(w, other, id)).status, 403);
  });
});

describe("worker merging and order", () => {
  it("merges wakes of a running Issue into one follow-up job", async () => {
    const w = worker();
    await registerRepo(w);
    const key = await checkIn(w);
    const socket = await connect(w, key);
    const running = await webhook(w, "issues", issuePayload(5));
    const one = await webhook(w, "issues", issuePayload(5, { assignees: [{ id: 100 }] }));
    const review = {
      action: "submitted",
      sender: { login: "bob" },
      repository: { full_name: "acme/app" },
      pull_request: { head: { ref: "nibfin/issue-5", repo: { full_name: "acme/app" } } },
    };
    const two = await webhook(w, "pull_request_review", review);
    assert.equal(one.body.state, "queued");
    assert.deepEqual(two.body, { state: "merged", id: one.body.id });
    assert.deepEqual(jobIds(socket), [running.body.id]);
    await done(w, key, running.body.id as string);
    const followUp = socket.messages()[1];
    assert.equal(followUp.id, one.body.id);
    assert.deepEqual(followUp.writers, ["ann", "bob"]);
    assert.equal(followUp.assignee, 100);
    assert.equal(socket.sent.length, 2);
  });

  it("keeps an Issue's order and lets other Issues' light jobs pass", async () => {
    const w = worker();
    await registerRepo(w);
    const key = await checkIn(w);
    const socket = await connect(w, key, { claude: 1 });
    const job = (issue: number, stage: string) =>
      addJob(w, key, { repo: "acme/app", issue, stage, assignee: ownerId });
    const busy = await job(1, "deliver");
    const waiting = await job(2, "shape");
    const later = await job(2, "route");
    const other = await job(3, "finish");
    assert.deepEqual(jobIds(socket), [busy.body.id, other.body.id]);
    assert.equal(socket.messages()[0].provider, "claude");
    await done(w, key, busy.body.id as string);
    assert.deepEqual(jobIds(socket).slice(2), [waiting.body.id]);
    await done(w, key, waiting.body.id as string);
    assert.deepEqual(jobIds(socket).slice(3), [later.body.id]);
  });
});

describe("worker jobs from Core", () => {
  it("checks the job and the repository", async () => {
    const w = worker();
    const key = await checkIn(w);
    const base = { repo: "acme/app", issue: 1, stage: "route" };
    for (const json of [
      { ...base, repo: 3 },
      { ...base, repo: "acme" },
      { ...base, issue: 0 },
      { ...base, issue: "1" },
      { ...base, stage: "merge" },
      { ...base, reason: "two words" },
      { ...base, assignee: 1.5 },
      { ...base, assignee: "ann" },
    ]) {
      const answer = await addJob(w, key, json);
      assert.equal(answer.status, 400, JSON.stringify(json));
    }
    const unregistered = await addJob(w, key, base);
    assert.deepEqual(unregistered.body.code, "REPO_NOT_REGISTERED");
  });

  it("needs a served Assignee for an agent job and for any known one", async () => {
    const w = worker();
    await registerRepo(w);
    const key = await checkIn(w);
    const base = { repo: "acme/app", issue: 1 };
    const ignored = { state: "ignored", code: "ASSIGNEE_NOT_SERVED" };
    assert.deepEqual((await addJob(w, key, { ...base, stage: "shape" })).body, ignored);
    const other = { ...base, stage: "route", assignee: 7 };
    assert.deepEqual((await addJob(w, key, other)).body, ignored);
    const light = { ...base, stage: "route", reason: "ci-failure", assignee: null };
    assert.equal((await addJob(w, key, light)).body.state, "queued");
    const plain = { ...base, stage: "finish" };
    assert.equal((await addJob(w, key, plain)).body.state, "queued");
    const agent = { ...base, stage: "deliver", reason: "review", assignee: ownerId };
    assert.equal((await addJob(w, key, agent)).body.state, "queued");
  });
});

describe("worker installation tokens", () => {
  it("mints a token only for a job started on this host", async () => {
    const w = worker();
    await registerRepo(w);
    const key = await checkIn(w);
    const other = await checkIn(w, "desktop");
    await connect(w, key);
    const { body } = await webhook(w, "issues", issuePayload(5));
    const path = `/jobs/${body.id as string}/token`;
    const minted = await call(w, path, { method: "POST", token: key });
    assert.deepEqual(minted.body, {
      token: installationToken,
      expires_at: "2026-11-30T10:00:00Z",
      bot,
    });
    assert.equal(minted.response.headers.get("cache-control"), "no-store");
    assert.equal((await call(w, path, { method: "POST", token: other })).status, 403);
    assert.equal((await call(w, path, { method: "POST", token: "nope" })).status, 401);
    assert.equal((await call(w, path, { method: "POST" })).status, 401);
    const unknown = `/jobs/${crypto.randomUUID()}/token`;
    assert.equal((await call(w, unknown, { method: "POST", token: key })).status, 403);
  });

  it("does not mint for a queued job or a repository without the App", async () => {
    const w = worker({ "GET /repos/acme/app/installation": { status: 404 } });
    await registerRepo(w);
    const key = await checkIn(w);
    const { body } = await webhook(w, "issues", issuePayload(5));
    const path = `/jobs/${body.id as string}/token`;
    assert.equal((await call(w, path, { method: "POST", token: key })).status, 403);
    await connect(w, key);
    const answer = await call(w, path, { method: "POST", token: key });
    assert.equal(answer.status, 409);
    assert.equal(answer.body.code, "APP_NOT_INSTALLED");
  });

  it("looks the App bot up once, and again only for a renamed App", async () => {
    const installation = "GET /repos/acme/app/installation";
    const w = worker({
      [installation]: [
        tokenRoutes[installation],
        tokenRoutes[installation],
        { status: 200, body: { id: 42, app_slug: "nibfin-renamed" } },
      ],
      "GET /users/nibfin-renamed%5Bbot%5D": {
        status: 200,
        body: { login: "nibfin-renamed[bot]", id: 8 },
      },
    });
    await registerRepo(w);
    const key = await checkIn(w);
    await connect(w, key);
    const { body } = await webhook(w, "issues", issuePayload(5));
    const path = `/jobs/${body.id as string}/token`;
    const lookups = (login: string) =>
      w.deps.calls.filter((c) => c.url === `/users/${login}%5Bbot%5D`).length;
    assert.deepEqual((await call(w, path, { method: "POST", token: key })).body.bot, bot);
    assert.deepEqual((await call(w, path, { method: "POST", token: key })).body.bot, bot);
    assert.equal(lookups("nibfin-acme"), 1);
    const kept = await w.state.storage.get("meta:bot");
    assert.deepEqual(kept, { slug: "nibfin-acme", ...bot });
    const renamed = await call(w, path, { method: "POST", token: key });
    assert.deepEqual(renamed.body.bot, { login: "nibfin-renamed[bot]", id: 8 });
    assert.equal(lookups("nibfin-renamed"), 1);
    assert.equal(lookups("nibfin-acme"), 1);
  });

  it("answers 502 without a token when the bot cannot be read", async () => {
    const w = worker({ "GET /users/nibfin-acme%5Bbot%5D": { status: 500 } });
    await registerRepo(w);
    const key = await checkIn(w);
    await connect(w, key);
    const { body } = await webhook(w, "issues", issuePayload(5));
    const path = `/jobs/${body.id as string}/token`;
    const answer = await call(w, path, { method: "POST", token: key });
    assert.equal(answer.status, 502);
    assert.equal(answer.body.code, "GITHUB_UNAVAILABLE");
    assert.equal(answer.body.token, undefined);
    assert.equal(await w.state.storage.get("meta:bot"), undefined);
  });
});

describe("worker secrets", () => {
  it("never answers, logs or stores a credential it did not just issue", async () => {
    const w = worker();
    await registerRepo(w);
    const key = await checkIn(w);
    await connect(w, key);
    const { body } = await webhook(w, "issues", issuePayload(5));
    const id = body.id as string;
    const minted = await call(w, `/jobs/${id}/token`, { method: "POST", token: key });
    const status = await call(w, "/status", { token: key });
    await done(w, key, id);
    const stored = JSON.stringify([...w.state.storage.data]);
    const seen = [stored, logs.join("\n"), JSON.stringify(status.body)].join("\n");
    for (const secret of [
      keyLine,
      "WEBHOOK-SECRET-VALUE",
      ghToken,
      key,
      installationToken,
    ]) {
      assert.ok(!seen.includes(secret), secret);
    }
    assert.equal(minted.body.token, installationToken);
    assert.deepEqual(minted.body.bot, bot);
  });
});

describe("worker records and summaries", () => {
  it("reports 24 hours of records and counts, and Live without names", async () => {
    const w = worker();
    await registerRepo(w);
    const key = await checkIn(w);
    const socket = await connect(w, key, { claude: 2, codex: 1 });
    const old = await webhook(w, "push", {
      repository: { full_name: "acme/app", default_branch: "main" },
      ref: "refs/heads/main",
      after: "abc",
    });
    await done(w, key, old.body.id as string, "routed");
    w.deps.clock.now += 25 * 60 * 60 * 1000;
    const agent = { repo: "acme/app", issue: 2, stage: "shape", assignee: ownerId };
    const running = await addJob(w, key, agent);
    const finished = await addJob(w, key, { ...agent, issue: 3, stage: "route" });
    await done(w, key, finished.body.id as string, "STAGE_BLOCKED");
    await addJob(w, key, { ...agent, issue: 2, stage: "route" });
    const status = await call(w, "/status", { token: key });
    assert.deepEqual(status.body, {
      hosts: [
        {
          name: "laptop",
          login: "ann",
          online: true,
          slots: { claude: 2, codex: 1 },
          busy: 1,
        },
      ],
      slots: { claude: { total: 2, busy: 1 }, codex: { total: 1, busy: 0 } },
      queued: 1,
      running: 1,
      records: [
        {
          repo: "acme/app",
          issue: 3,
          stage: "route",
          host: "laptop",
          startedAt: w.deps.clock.now,
          endedAt: w.deps.clock.now,
          result: "STAGE_BLOCKED",
        },
      ],
    });
    const live = await call(w, "/live");
    assert.deepEqual(live.body, {
      hosts: { online: 1, total: 1 },
      slots: { claude: { total: 2, busy: 1 }, codex: { total: 1, busy: 0 } },
      queued: 1,
      running: 1,
    });
    assert.ok(running.body.id);
    socket.closed = { code: 1006 };
    const offline = await call(w, "/status", { token: key });
    assert.deepEqual(offline.body.hosts, [
      { name: "laptop", login: "ann", online: false, slots: {}, busy: 1 },
    ]);
  });

  it("counts a busy provider the host no longer declares", async () => {
    const w = worker();
    await registerRepo(w);
    const key = await checkIn(w);
    const socket = await connect(w, key, { claude: 1 });
    const shape = { repo: "acme/app", issue: 2, stage: "shape", assignee: ownerId };
    await addJob(w, key, shape);
    const hello = { type: "hello", slots: { codex: 1 } };
    await w.service.message(socket, JSON.stringify(hello));
    const live = await call(w, "/live");
    assert.deepEqual(live.body.slots, {
      codex: { total: 1, busy: 0 },
      claude: { total: 0, busy: 1 },
    });
  });
});

describe("worker identity", () => {
  it("gives a user Worker's host key only to its owner", async () => {
    const w = worker({ "GET /user": { status: 200, body: { id: 7, login: "bob" } } });
    const answer = await call(w, "/hosts", {
      method: "POST",
      token: "gho_bob",
      json: { name: "laptop" },
    });
    assert.equal(answer.status, 403);
    assert.equal(answer.body.code, "NOT_OWNER");
    const missing = await call(w, "/hosts", { method: "POST", json: { name: "x" } });
    assert.equal(missing.body.code, "GH_TOKEN_MISSING");
    const badName = await call(worker(), "/hosts", {
      method: "POST",
      token: ghToken,
      json: { name: "a b" },
    });
    assert.equal(badName.body.code, "HOST_NAME_INVALID");
  });

  it("gives an organization Worker's host key only to active members", async () => {
    const membership = "GET /user/memberships/orgs/acme";
    const active: Reply = { status: 200, body: { state: "active" } };
    const member = worker({ [membership]: active }, true);
    assert.ok(await checkIn(member));
    const outsider = worker({ [membership]: { status: 404 } }, true);
    const answer = await call(outsider, "/hosts", {
      method: "POST",
      token: ghToken,
      json: { name: "laptop" },
    });
    assert.equal(answer.body.code, "NOT_MEMBER");
  });

  it("serves a member's Issue only on that member's hosts", async () => {
    const membership = "GET /user/memberships/orgs/acme";
    const users: Reply[] = [
      { status: 200, body: { id: 100, login: "ann" } },
      { status: 200, body: { id: 7, login: "bob" } },
    ];
    const w = worker(
      {
        "GET /user": users,
        [membership]: { status: 200, body: { state: "active" } },
      },
      true,
    );
    const ann = await checkIn(w);
    const bob = await checkIn(w, "laptop");
    await registerRepo(w);
    const annSocket = await connect(w, ann);
    const bobSocket = await connect(w, bob);
    const bobs = await webhook(w, "issues", issuePayload(5, { assignees: [{ id: 7 }] }));
    const stranger = issuePayload(6, { assignees: [{ id: 9 }] });
    const strangers = await webhook(w, "issues", stranger);
    assert.equal(strangers.body.code, "ASSIGNEE_NOT_SERVED");
    assert.deepEqual(jobIds(bobSocket), [bobs.body.id]);
    assert.deepEqual(annSocket.sent, []);
  });

  it("revokes a key at once and puts the host's jobs back in their place", async () => {
    const w = worker();
    await registerRepo(w);
    const key = await checkIn(w);
    const spare = await checkIn(w, "desktop");
    const socket = await connect(w, key, { claude: 1 });
    const first = await addJob(w, key, {
      repo: "acme/app",
      issue: 1,
      stage: "shape",
      assignee: ownerId,
    });
    const second = await webhook(w, "issues", issuePayload(2));
    assert.deepEqual(jobIds(socket), [first.body.id, second.body.id]);
    const revoked = await call(w, "/hosts/self", { method: "DELETE", token: key });
    assert.deepEqual(revoked.body, { state: "revoked" });
    assert.deepEqual(socket.closed, { code: 4001, reason: "HOST_KEY_INVALID" });
    assert.equal((await call(w, "/status", { token: key })).status, 401);
    const other = await connect(w, spare, { claude: 1 });
    assert.deepEqual(jobIds(other), [first.body.id, second.body.id]);
  });

  it("never restarts a revoked host's jobs on its still-closing socket", async () => {
    const w = worker();
    await registerRepo(w);
    const key = await checkIn(w);
    const spare = await checkIn(w, "desktop");
    const socket = await connect(w, key, { claude: 1 });
    const { body } = await webhook(w, "issues", issuePayload(2));
    assert.deepEqual(jobIds(socket), [body.id]);
    w.state.lingerClosed = true;
    await call(w, "/hosts/self", { method: "DELETE", token: key });
    assert.deepEqual(socket.closed, { code: 4001, reason: "HOST_KEY_INVALID" });
    assert.ok(w.state.getWebSockets().includes(socket));
    const status = await call(w, "/status", { token: spare });
    assert.equal(status.body.queued, 1);
    assert.equal(status.body.running, 0);
    w.state.finishClosing();
    const other = await connect(w, spare, { claude: 1 });
    assert.deepEqual(jobIds(other), [body.id]);
  });

  it("replaces a host's key, closing its sockets and keeping its jobs", async () => {
    const w = worker();
    await registerRepo(w);
    const key = await checkIn(w);
    const socket = await connect(w, key);
    const { body } = await webhook(w, "issues", issuePayload(2));
    socket.failClose = false;
    const fresh = await checkIn(w);
    assert.notEqual(fresh, key);
    assert.deepEqual(socket.closed, { code: 4001, reason: "HOST_KEY_REPLACED" });
    assert.equal((await call(w, "/status", { token: key })).status, 401);
    const again = await connect(w, fresh);
    assert.deepEqual(jobIds(again), [body.id]);
  });
});

describe("worker host messages", () => {
  it("closes a socket that says anything but a valid hello", async () => {
    const w = worker();
    const key = await checkIn(w);
    for (const message of [
      "not json",
      JSON.stringify({ type: "ping" }),
      JSON.stringify(null),
      JSON.stringify({ type: "hello", slots: [] }),
      JSON.stringify({ type: "hello", slots: { Claude: 1 } }),
      JSON.stringify({ type: "hello", slots: { claude: 65 } }),
      JSON.stringify({ type: "hello", slots: { claude: -1 } }),
      JSON.stringify({ type: "hello", slots: { claude: 1.5 } }),
      JSON.stringify({
        type: "hello",
        slots: Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`p${i}`, 1])),
      }),
      new ArrayBuffer(2),
    ]) {
      await call(w, "/hosts/connect", { token: key, headers: { upgrade: "websocket" } });
      const socket = w.state.accepted.at(-1)?.socket as FakeSocket;
      await w.service.message(socket, message);
      assert.deepEqual(socket.closed, { code: 1008, reason: "HOST_MESSAGE_INVALID" });
    }
  });

  it("closes the socket of a revoked host or without its host", async () => {
    const w = worker();
    const key = await checkIn(w);
    await call(w, "/hosts/connect", { token: key, headers: { upgrade: "websocket" } });
    const socket = w.state.accepted.at(-1)?.socket as FakeSocket;
    await call(w, "/hosts/self", { method: "DELETE", token: key });
    socket.closed = undefined;
    await w.service.message(socket, JSON.stringify({ type: "hello", slots: {} }));
    assert.deepEqual(socket.closed, { code: 4001, reason: "HOST_KEY_INVALID" });
    const bare = w.sockets.pair()[1];
    bare.failClose = true;
    await w.service.message(bare, "{}");
    assert.equal(bare.closed, undefined);
    w.state.acceptWebSocket(w.sockets.pair()[1], []);
    assert.deepEqual((await call(w, "/live")).body.hosts, { online: 0, total: 0 });
  });

  it("needs a WebSocket upgrade to connect", async () => {
    const w = worker();
    const key = await checkIn(w);
    const answer = await call(w, "/hosts/connect", { token: key });
    assert.equal(answer.status, 426);
  });
});

describe("worker registry and routes", () => {
  it("registers, lists and removes repositories for the owner", async () => {
    const w = worker();
    assert.deepEqual((await registerRepo(w, "Acme/App")).body, {
      state: "registered",
      repo: "Acme/App",
    });
    await registerRepo(w, "bob/tool");
    const listed = await call(w, "/repos", { token: ghToken });
    assert.deepEqual(
      (listed.body.repos as Array<{ repo: string }>).map((item) => item.repo),
      ["Acme/App", "bob/tool"],
    );
    const removed = await call(w, "/repos/acme/app", {
      method: "DELETE",
      token: ghToken,
    });
    assert.deepEqual(removed.body, { state: "unregistered", repo: "acme/app" });
    const ignored = await webhook(w, "issues", issuePayload(1));
    assert.equal(ignored.body.code, "REPO_NOT_REGISTERED");
    const bad = await call(w, "/repos/-x/y", { method: "PUT", token: ghToken });
    assert.equal(bad.body.code, "REPO_INVALID");
  });

  it("answers 404 for unknown endpoints", async () => {
    const w = worker();
    const key = await checkIn(w);
    for (const [path, method] of [
      ["/nothing", "GET"],
      ["/jobs/abc", "POST"],
      ["/status", "POST"],
      ["/repos/a/b", "POST"],
    ]) {
      const answer = await call(w, path, { method, token: key });
      assert.equal(answer.status, 404, path);
    }
  });
});

describe("worker App maintenance", () => {
  const workerUrl = "https://worker.example/webhook";
  const workerSecret = "WEBHOOK-SECRET-VALUE";
  const appSecret = "APP-SECRET-SET-BY-HAND";
  const hookPath = "/app/hook/config";
  const app: Reply = { status: 200, body: { slug: "nibfin" } };
  const hookReply = (url: string | null, secret: unknown): Reply =>
    ({ status: 200, body: { content_type: "json", insecure_ssl: "0", url, secret } });
  const membership = "GET /user/memberships/orgs/acme";
  const role = (state: string, value: string): Reply =>
    ({ status: 200, body: { state, role: value } });

  function keyed(privateKey: string, routes: Record<string, Reply | Reply[]> = {}) {
    return fakeWorker({
      routes: { "GET /user": owner, ...routes },
      config: { ...userConfig, privateKey },
    });
  }

  it("serves only the owner of a user Worker", async () => {
    const w = worker({
      "GET /user": { status: 200, body: { id: 7, login: "bob" } },
      "GET /app": app,
    });
    for (const [method, path] of [["GET", "/app/status"], ["POST", "/app/sync"]]) {
      const other = await call(w, path, { method, token: "gho_bob" });
      assert.equal(other.status, 403);
      assert.equal(other.body.code, "NOT_OWNER");
      const missing = await call(w, path, { method });
      assert.equal(missing.status, 401);
      assert.equal(missing.body.code, "GH_TOKEN_MISSING");
    }
    const refused = await call(worker({ "GET /user": { status: 401 } }), "/app/status", {
      token: "gho_bad",
    });
    assert.equal(refused.status, 401);
    assert.equal(refused.body.code, "GH_TOKEN_INVALID");
    assert.ok(!w.deps.calls.some((item) => item.url.startsWith("/app")));
  });

  it("serves only an active admin of an organization Worker", async () => {
    const routes = { "GET /app": app, [`GET ${hookPath}`]: hookReply(workerUrl, "x") };
    const admin = worker({ ...routes, [membership]: role("active", "admin") }, true);
    assert.equal((await call(admin, "/app/status", { token: ghToken })).status, 200);
    for (const reply of [
      role("active", "member"),
      role("pending", "admin"),
      { status: 404 },
    ] as Reply[]) {
      const w = worker({ ...routes, [membership]: reply }, true);
      for (const [method, path] of [["GET", "/app/status"], ["POST", "/app/sync"]]) {
        const answer = await call(w, path, { method, token: ghToken });
        assert.equal(answer.status, 403);
        assert.equal(answer.body.code, "NOT_ADMIN");
      }
      assert.ok(!w.deps.calls.some((item) => item.url.startsWith("/app")));
    }
    const member = worker({ [membership]: role("active", "member") }, true);
    assert.ok(await checkIn(member), "members still check in hosts");
  });

  it("reports a usable key, the App's webhook and how its secret compares", async () => {
    for (const [secret, expected] of [
      [workerSecret, "match"],
      [appSecret, "mismatch"],
      [null, "absent"],
      ["********", "hidden"],
    ]) {
      const w = worker({
        "GET /app": app,
        [`GET ${hookPath}`]: hookReply("https://elsewhere.example/hook", secret),
      });
      const answer = await call(w, "/app/status", { token: ghToken });
      assert.equal(answer.status, 200);
      assert.deepEqual(answer.body, {
        key: "usable",
        worker_url: workerUrl,
        hook: {
          url: "https://elsewhere.example/hook",
          url_matches: false,
          secret: expected,
        },
      });
      assert.equal(answer.response.headers.get("cache-control"), "no-store");
    }
    const matching = worker({
      "GET /app": app,
      [`GET ${hookPath}`]: hookReply(workerUrl, workerSecret),
    });
    const answer = await call(matching, "/app/status", { token: ghToken });
    assert.deepEqual(answer.body.hook, {
      url: workerUrl,
      url_matches: true,
      secret: "match",
    });
    assert.ok(logs.some((line) => line.includes('"APP_STATUS_READ"')));
  });

  it("reports a missing, invalid or rejected key without hook data", async () => {
    const missing = await call(keyed(""), "/app/status", { token: ghToken });
    assert.deepEqual(missing.body, { key: "missing", worker_url: workerUrl });
    const invalid = await call(keyed("not a key"), "/app/status", { token: ghToken });
    assert.deepEqual(invalid.body, { key: "invalid", worker_url: workerUrl });
    const rejected = await call(
      worker({ "GET /app": { status: 401 } }),
      "/app/status",
      { token: ghToken },
    );
    assert.equal(rejected.status, 200);
    assert.deepEqual(rejected.body, { key: "rejected", worker_url: workerUrl });
    const keyStates = logs
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((line) => line.code === "APP_STATUS_READ")
      .map((line) => line.key);
    assert.deepEqual(keyStates, ["missing", "invalid", "rejected"]);
  });

  it("passes on a signing failure that is not about the key", async () => {
    const signing = mock.method(crypto.subtle, "sign", () =>
      Promise.reject(new Error("engine down")));
    try {
      const answer = await call(worker(), "/app/status", { token: ghToken });
      assert.equal(answer.status, 500);
      assert.equal(answer.body.code, "WORKER_FAILED");
    } finally {
      signing.mock.restore();
    }
  });

  it("answers a GitHub outage as one", async () => {
    const down = await call(worker({ "GET /app": { status: 503 } }), "/app/status", {
      token: ghToken,
    });
    assert.equal(down.status, 502);
    assert.equal(down.body.code, "GITHUB_UNAVAILABLE");
    const hookDown = await call(
      worker({ "GET /app": app, [`GET ${hookPath}`]: { status: 503 } }),
      "/app/status",
      { token: ghToken },
    );
    assert.equal(hookDown.body.code, "GITHUB_UNAVAILABLE");
    const patchDown = await call(
      worker({ [`PATCH ${hookPath}`]: { status: 503 } }),
      "/app/sync",
      { method: "POST", token: ghToken },
    );
    assert.equal(patchDown.status, 502);
    assert.equal(patchDown.body.code, "GITHUB_UNAVAILABLE");
  });

  it("points the App webhook back at this Worker and reads it back", async () => {
    const w = worker({
      [`PATCH ${hookPath}`]: { status: 200, body: {} },
      [`GET ${hookPath}`]: hookReply(workerUrl, workerSecret),
    });
    const answer = await call(w, "/app/sync", { method: "POST", token: ghToken });
    assert.equal(answer.status, 200);
    assert.deepEqual(answer.body, { state: "synced", url: workerUrl, secret: "match" });
    const patch = w.deps.calls.find((item) => item.method === "PATCH");
    assert.deepEqual(patch?.body, { url: workerUrl, secret: workerSecret });
    assert.match(patch?.auth ?? "", /^Bearer [\w-]+\.[\w-]+\.[\w-]+$/);
    const again = await call(w, "/app/sync", { method: "POST", token: ghToken });
    assert.deepEqual(again.body, answer.body);
    const patches = w.deps.calls.filter((item) => item.method === "PATCH");
    assert.deepEqual(patches[1].body, patches[0].body);
    assert.ok(logs.some((line) => line.includes('"APP_HOOK_SYNCED"')));
    const hidden = worker({
      [`PATCH ${hookPath}`]: { status: 200, body: {} },
      [`GET ${hookPath}`]: hookReply(workerUrl, "********"),
    });
    const masked = await call(hidden, "/app/sync", { method: "POST", token: ghToken });
    assert.deepEqual(masked.body, { state: "synced", url: workerUrl, secret: "hidden" });
  });

  it("refuses a read-back that differs", async () => {
    for (const reply of [
      hookReply("https://elsewhere.example/hook", workerSecret),
      hookReply(workerUrl, appSecret),
      hookReply(null, workerSecret),
    ]) {
      const w = worker({
        [`PATCH ${hookPath}`]: { status: 200, body: {} },
        [`GET ${hookPath}`]: reply,
      });
      const answer = await call(w, "/app/sync", { method: "POST", token: ghToken });
      assert.equal(answer.status, 502);
      assert.equal(answer.body.code, "APP_HOOK_NOT_SYNCED");
    }
  });

  it("syncs only with a usable key", async () => {
    const sync = { method: "POST", token: ghToken };
    const missing = await call(keyed(""), "/app/sync", sync);
    assert.equal(missing.status, 500);
    assert.deepEqual(missing.body, {
      code: "WORKER_CONFIG_MISSING",
      message: "NIBFIN_APP_PRIVATE_KEY is not set",
    });
    const invalid = await call(keyed("not a key"), "/app/sync", {
      method: "POST",
      token: ghToken,
    });
    assert.equal(invalid.status, 500);
    assert.equal(invalid.body.code, "APP_KEY_INVALID");
    const rejected = await call(
      worker({ [`PATCH ${hookPath}`]: { status: 401 } }),
      "/app/sync",
      { method: "POST", token: ghToken },
    );
    assert.equal(rejected.status, 500);
    assert.equal(rejected.body.code, "APP_AUTH_REJECTED");
  });

  it("never answers or logs the key, the JWT or a secret", async () => {
    const seen: string[] = [];
    const jwts: string[] = [];
    for (const [routes, method, path] of [
      [{ "GET /app": app, [`GET ${hookPath}`]: hookReply(workerUrl, appSecret) },
        "GET", "/app/status"],
      [{ "GET /app": app, [`GET ${hookPath}`]: hookReply(workerUrl, workerSecret) },
        "GET", "/app/status"],
      [{
        [`PATCH ${hookPath}`]: { status: 200, body: {} },
        [`GET ${hookPath}`]: hookReply(workerUrl, workerSecret),
      }, "POST", "/app/sync"],
      [{
        [`PATCH ${hookPath}`]: { status: 200, body: {} },
        [`GET ${hookPath}`]: hookReply(workerUrl, appSecret),
      }, "POST", "/app/sync"],
      [{ [`PATCH ${hookPath}`]: { status: 401 } }, "POST", "/app/sync"],
    ] as Array<[Record<string, Reply>, string, string]>) {
      const w = worker(routes);
      const answer = await call(w, path, { method, token: ghToken });
      seen.push(JSON.stringify(answer.body), JSON.stringify([...w.state.storage.data]));
      jwts.push(
        ...w.deps.calls
          .filter((item) => item.url.startsWith("/app"))
          .map((item) => (item.auth ?? "").replace("Bearer ", "")),
      );
    }
    const text = [...seen, logs.join("\n")].join("\n");
    assert.ok(jwts.length > 0);
    for (const secret of [keyLine, workerSecret, appSecret, ghToken, ...jwts]) {
      assert.ok(!text.includes(secret), secret);
    }
  });
});
