import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import {
  addJob,
  call,
  checkIn,
  connect,
  counts,
  done,
  userToken,
  issuePayload,
  jobIds,
  registerRepo,
  webhook,
} from "./drive-worker.test.ts";
import {
  type FakeSocket,
  fakeWorker,
  ownerId,
  type Reply,
  appConfig,
} from "./fake-worker.test.ts";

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

const installationToken = "ghs_INSTALLATION_TOKEN";
const owner: Reply = { status: 200, body: { id: ownerId, login: "ann" } };
/** One page of the installation's repositories, `owner/name` each, out of `total`. */
function listed(repos: string[], total = repos.length): Reply {
  const repositories = repos.map((fullName, index) => ({
    id: index + 1,
    name: fullName.split("/")[1],
    full_name: fullName,
  }));
  return { status: 200, body: { total_count: total, repositories } };
}

const tokenRoutes: Record<string, Reply> = {
  "GET /repos/acme/app/installation": {
    status: 200,
    body: { id: 42, app_slug: "nibfin-acme" },
  },
  "POST /app/installations/42/access_tokens": {
    status: 201,
    body: { token: installationToken, expires_at: "2026-11-30T10:00:00Z" },
  },
  "GET /installation/repositories": listed(["acme/app", "acme/b", "acme/c"]),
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
  const config = { ...appConfig, privateKey: pem };
  return fakeWorker({
    routes: { "GET /user": owner, ...tokenRoutes, ...routes },
    config,
    organization,
  });
}

describe("worker webhooks", () => {
  it("queues one route job for a registered repository", async () => {
    const w = worker();
    await registerRepo(w);
    const answer = await webhook(w, "issues", issuePayload(5));
    assert.equal(answer.status, 202);
    assert.equal(answer.body.state, "queued");
    assert.equal((await counts(w)).queued, 1);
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
    assert.equal((await counts(w)).queued, 0);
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
    assert.equal((await counts(w)).running, 1);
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
    const after = await counts(w);
    assert.equal(after.queued, 0);
    assert.equal(after.running, 0);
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
        // Registering reads the repository's offline limit, then two tokens.
        tokenRoutes[installation],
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

  it("covers the registered repositories of the job's installation", async () => {
    const w = worker();
    await registerRepo(w);
    await registerRepo(w, "acme/b");
    await registerRepo(w, "acme/other-installation");
    const key = await checkIn(w);
    await connect(w, key);
    const { body } = await webhook(w, "issues", issuePayload(5));
    const id = body.id as string;
    const before = w.deps.calls.length;
    const minted = await call(w, `/jobs/${id}/token`, { method: "POST", token: key });
    assert.equal(minted.status, 200);
    const mints = w.deps.calls.filter((c) => c.url.endsWith("/access_tokens"));
    assert.deepEqual(mints.at(-1)?.body, { repositories: ["app", "b"] });
    // Installation, listing token, one page, final token and the bot: 5 of 50.
    assert.equal(w.deps.calls.length - before, 5);
    const line = logs.find((text) => text.includes("TOKEN_MINTED")) ?? "";
    assert.deepEqual(JSON.parse(line), {
      code: "TOKEN_MINTED",
      id,
      repo: "acme/app",
      repos: 2,
      bot: bot.login,
    });
    assert.ok(!logs.some((text) => text.includes("TOKEN_REPOS_LIMITED")));
  });

  it("still covers a job repository unregistered while it waited", async () => {
    const w = worker();
    await registerRepo(w);
    await registerRepo(w, "acme/c");
    const key = await checkIn(w);
    await connect(w, key);
    const { body } = await webhook(w, "issues", issuePayload(5));
    const removed = await call(w, "/repos/acme/app", {
      method: "DELETE",
      token: userToken,
    });
    assert.equal(removed.status, 200);
    const path = `/jobs/${body.id as string}/token`;
    const minted = await call(w, path, { method: "POST", token: key });
    assert.equal(minted.status, 200);
    const mints = w.deps.calls.filter((c) => c.url.endsWith("/access_tokens"));
    assert.deepEqual(mints.at(-1)?.body, { repositories: ["app", "c"] });
  });

  it("logs counts when the listing is cut off, and still mints", async () => {
    const page = (n: number) =>
      listed(Array.from({ length: 100 }, (_, i) => `acme/p${n}-${i}`), 600);
    const w = worker({
      "GET /installation/repositories": [1, 2, 3, 4, 5, 6].map(page),
    });
    await registerRepo(w);
    const key = await checkIn(w);
    await connect(w, key);
    const { body } = await webhook(w, "issues", issuePayload(5));
    const id = body.id as string;
    const minted = await call(w, `/jobs/${id}/token`, { method: "POST", token: key });
    assert.equal(minted.status, 200);
    const line = logs.find((text) => text.includes("TOKEN_REPOS_LIMITED")) ?? "";
    assert.deepEqual(JSON.parse(line), {
      code: "TOKEN_REPOS_LIMITED",
      id,
      repo: "acme/app",
      installed: 600,
      checked: 500,
      kept: 1,
    });
    assert.ok(!logs.join("\n").includes(installationToken));
  });

  it("answers 502 without a token when the listing fails", async () => {
    const w = worker({ "GET /installation/repositories": { status: 403 } });
    await registerRepo(w);
    const key = await checkIn(w);
    await connect(w, key);
    const { body } = await webhook(w, "issues", issuePayload(5));
    const path = `/jobs/${body.id as string}/token`;
    const answer = await call(w, path, { method: "POST", token: key });
    assert.equal(answer.status, 502);
    assert.equal(answer.body.code, "GITHUB_UNAVAILABLE");
    assert.equal(answer.body.token, undefined);
    assert.ok(!logs.join("\n").includes(installationToken));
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
      userToken,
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
  it("reports 24 hours of records and counts", async () => {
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
          verification: 0,
          shared: { total: 3, busy: 1 },
          busy: 1,
        },
      ],
      slots: { claude: { total: 2, busy: 1 }, codex: { total: 1, busy: 0 } },
      shared: { total: 3, busy: 1 },
      providers: { claude: { busy: 1 }, codex: { busy: 0 } },
      verification: { total: 0, busy: 0 },
      queued: 1,
      running: 1,
      jobs: [
        {
          repo: "acme/app",
          issue: 2,
          stage: "shape",
          state: "running",
          host: "laptop",
          online: true,
        },
        {
          repo: "acme/app",
          issue: 2,
          stage: "route",
          state: "queued",
          waiting: "EARLIER_JOB",
        },
      ],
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
      diagnostics: [],
    });
    assert.deepEqual(await counts(w), {
      hosts: { online: 1, total: 1 },
      slots: { claude: { total: 2, busy: 1 }, codex: { total: 1, busy: 0 } },
      shared: { total: 3, busy: 1 },
      providers: { claude: { busy: 1 }, codex: { busy: 0 } },
      verification: { total: 0, busy: 0 },
      queued: 1,
      running: 1,
    });
    assert.ok(running.body.id);
    socket.closed = { code: 1006 };
    const offline = await call(w, "/status", { token: key });
    assert.deepEqual(offline.body.hosts, [
      {
        name: "laptop",
        login: "ann",
        online: false,
        slots: {},
        verification: 0,
        shared: { total: 0, busy: 1 },
        busy: 1,
      },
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
    assert.deepEqual((await counts(w)).slots, {
      codex: { total: 1, busy: 0 },
      claude: { total: 0, busy: 1 },
    });
  });
});

describe("worker shared job count", () => {
  const shape = (issue: number) =>
    ({ repo: "acme/app", issue, stage: "shape", assignee: ownerId });
  /** The providers of the job messages a socket got, in order. */
  const providers = (socket: FakeSocket) =>
    socket.messages().flatMap(({ type, provider }) =>
      (type === "job" ? [provider] : []));
  /** What a host sends so that a Worker without `station` never over-sends. */
  const transition = (jobs: number) =>
    ({ station: { jobs, providers: ["claude", "codex"] } });

  async function ready(
    slots: Record<string, number>,
    extra: Record<string, unknown> = {},
  ) {
    const w = worker();
    await registerRepo(w);
    const key = await checkIn(w);
    const socket = await connect(w, key, slots, extra);
    return { w, key, socket };
  }

  it("never runs more agent jobs than the count, whatever the providers", async () => {
    const { w, key, socket } = await ready({ claude: 2, codex: 0 }, transition(2));
    for (const issue of [1, 2, 3]) {
      await addJob(w, key, shape(issue));
    }
    assert.deepEqual(providers(socket), ["claude", "codex"]);
    const found = await counts(w);
    assert.deepEqual(found.shared, { total: 2, busy: 2 });
    assert.deepEqual(found.providers, { claude: { busy: 1 }, codex: { busy: 1 } });
    assert.deepEqual(found.slots,
      { claude: { total: 2, busy: 1 }, codex: { total: 2, busy: 1 } });
    const status = (await call(w, "/status", { token: key })).body;
    const [item] = status.hosts as Array<Record<string, unknown>>;
    assert.deepEqual(item.shared, { total: 2, busy: 2 });
    assert.deepEqual(item.slots, { claude: 2, codex: 2 });
    await done(w, key, jobIds(socket)[0] as string);
    assert.deepEqual(providers(socket), ["claude", "codex", "claude"]);
  });

  it("sums an old hello, caps it at 64 and drops a provider with 0", async () => {
    const summed = await ready({ claude: 0, codex: 1, scripted: 1 });
    for (const issue of [1, 2, 3]) {
      await addJob(summed.w, summed.key, shape(issue));
    }
    assert.deepEqual(providers(summed.socket), ["codex", "scripted"]);
    const capped = await ready({ claude: 64, codex: 64 });
    assert.deepEqual((await counts(capped.w)).shared, { total: 64, busy: 0 });
  });

  it("gives no agent job to an old hello without any slot", async () => {
    const { w, key, socket } = await ready({ claude: 0, codex: 0 });
    await addJob(w, key, shape(1));
    assert.deepEqual(providers(socket), []);
    assert.deepEqual((await counts(w)).shared, { total: 0, busy: 0 });
  });

  it("forgets the count when a later hello is the old form", async () => {
    const { w, socket } = await ready({ claude: 5 }, transition(5));
    const hello = { type: "hello", slots: { claude: 1 } };
    await w.service.message(socket, JSON.stringify(hello));
    assert.deepEqual((await counts(w)).shared, { total: 1, busy: 0 });
  });
});

describe("worker identity", () => {
  it("gives a host key to any user who reaches the installation", async () => {
    const bob: Reply = { status: 200, body: { id: 7, login: "bob" } };
    const w = worker({ "GET /user": bob });
    assert.ok(await checkIn(w, "laptop", "ghu_bob"));
    const outside = worker({
      "GET /user": bob,
      "GET /user/installations": { status: 200, body: { installations: [] } },
    });
    const answer = await call(outside, "/hosts", {
      method: "POST",
      token: "ghu_bob",
      json: { name: "laptop" },
    });
    assert.deepEqual([answer.status, answer.body.code], [403, "NOT_IN_INSTALLATION"]);
    const missing = await call(w, "/hosts", { method: "POST", json: { name: "x" } });
    assert.equal(missing.body.code, "USER_TOKEN_MISSING");
    const badName = await call(worker(), "/hosts", {
      method: "POST",
      token: userToken,
      json: { name: "a b" },
    });
    assert.equal(badName.body.code, "HOST_NAME_INVALID");
  });

  it("refuses any other kind of token before asking GitHub", async () => {
    const w = worker();
    for (const token of ["gho_x", "ghp_x", "github_pat_x", "ghs_x", "ghr_x"]) {
      const answer = await call(w, "/repos", { token });
      assert.equal(answer.status, 401);
      assert.equal(answer.body.code, "USER_TOKEN_REQUIRED");
      assert.ok(!JSON.stringify(answer.body).includes(token));
    }
    assert.equal(w.deps.calls.length, 0);
    assert.equal(w.state.storage.data.size, 0);
  });

  it("refuses an unknown installation and one the token does not reach", async () => {
    const unknown = worker({ "GET /app/installations/42": { status: 404 } });
    const gone = await call(unknown, "/repos", { token: userToken });
    assert.deepEqual([gone.status, gone.body.code], [404, "INSTALLATION_UNKNOWN"]);
    // A user token of another App lists only that App's installations.
    const other = worker({
      "GET /user/installations": {
        status: 200,
        body: { installations: [{ id: 1 }] },
      },
    });
    const outside = await call(other, "/repos", { token: userToken });
    assert.equal(outside.body.code, "NOT_IN_INSTALLATION");
  });

  it("never stores or logs the user token", async () => {
    const w = worker();
    await registerRepo(w);
    await checkIn(w);
    const stored = JSON.stringify([...w.state.storage.data]);
    assert.ok(!stored.includes(userToken));
    assert.ok(!logs.join("").includes(userToken));
  });

  it("serves a registered user's Issue before their first host", async () => {
    const w = worker();
    await registerRepo(w);
    const payload = {
      ...issuePayload(5, { assignees: [{ id: ownerId }] }),
      repository: { full_name: "acme/app", owner: { id: ownerId } },
    };
    assert.equal((await webhook(w, "issues", payload)).body.state, "queued");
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
      ...[
        null,
        2,
        [],
        {},
        { jobs: 1 },
        { providers: ["claude"] },
        { jobs: 0, providers: ["claude"] },
        { jobs: 65, providers: ["claude"] },
        { jobs: 1.5, providers: ["claude"] },
        { jobs: "1", providers: ["claude"] },
        { jobs: 1, providers: [] },
        { jobs: 1, providers: "claude" },
        { jobs: 1, providers: ["Claude"] },
        { jobs: 1, providers: [1] },
        { jobs: 1, providers: ["claude", "claude"] },
        { jobs: 1, providers: Array.from({ length: 17 }, (_, i) => `p${i}`) },
      ].map((station) => JSON.stringify({ type: "hello", slots: {}, station })),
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
    assert.deepEqual((await counts(w)).hosts, { online: 0, total: 0 });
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
    const w = worker({ "GET /repos/bob/tool/installation": { status: 404 } });
    assert.deepEqual((await registerRepo(w, "Acme/App")).body, {
      state: "registered",
      repo: "Acme/App",
    });
    await registerRepo(w, "acme/tool");
    const foreign = await call(w, "/repos/bob/tool", {
      method: "PUT",
      token: userToken,
    });
    assert.deepEqual(
      [foreign.status, foreign.body.code],
      [409, "REPO_NOT_IN_INSTALLATION"],
    );
    const listed = await call(w, "/repos", { token: userToken });
    assert.deepEqual(
      (listed.body.repos as Array<{ repo: string }>).map((item) => item.repo),
      ["Acme/App", "acme/tool"],
    );
    const removed = await call(w, "/repos/acme/app", {
      method: "DELETE",
      token: userToken,
    });
    assert.deepEqual(removed.body, { state: "unregistered", repo: "acme/app" });
    const ignored = await webhook(w, "issues", issuePayload(1));
    assert.equal(ignored.body.code, "REPO_NOT_REGISTERED");
    const bad = await call(w, "/repos/-x/y", { method: "PUT", token: userToken });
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
