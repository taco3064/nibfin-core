// One Worker serving several App installations, driven through its entry: a webhook,
// the host's connection, the job, its token and `done`, and two installations that see
// nothing of each other.
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import "./fake-cloudflare.test.ts";
import { jobIds, settingRoutes, userToken } from "./drive-worker.test.ts";
import {
  appKey,
  fakeDeps,
  type FakeSocket,
  fakeWorker,
  installationRoutes,
  ownerId,
  type Reply,
  request,
} from "./fake-worker.test.ts";
import { failure } from "./http.ts";
import { myInstallations } from "./my-installations.ts";
import { route } from "./routes.ts";

const { default: entry } = await import("./index.ts");

const secret = "WEBHOOK-SECRET-VALUE";

let logMock: ReturnType<typeof mock.method>;

beforeEach(() => {
  logMock = mock.method(console, "log", () => undefined);
});

afterEach(() => {
  logMock.mock.restore();
});

/** What GitHub answers one installation, whose repository is always `acme/app`. */
function github(id: number): Record<string, Reply> {
  return {
    ...installationRoutes(false, id),
    ...settingRoutes("acme/app", { status: 404 }, id) as Record<string, Reply>,
    "GET /user": { status: 200, body: { id: ownerId, login: "ann" } },
    "GET /installation/repositories": {
      status: 200,
      body: {
        total_count: 1,
        repositories: [{ name: "app", full_name: "acme/app" }],
      },
    },
    "GET /users/nibfin-acme%5Bbot%5D": {
      status: 200,
      body: { login: "nibfin-acme[bot]", id: 7 },
    },
  };
}

/** A deployment with the three App settings and one object for each installation. */
function deployment() {
  const objects = new Map<string, ReturnType<typeof fakeWorker>>();
  const object = (id: number) => {
    const name = `installation:${id}`;
    const found = objects.get(name) ?? fakeWorker({ routes: github(id) });
    objects.set(name, found);
    return found;
  };
  const env = {
    NIBFIN_APP_CLIENT_ID: "Iv1.client",
    NIBFIN_APP_PRIVATE_KEY: appKey,
    NIBFIN_WEBHOOK_SECRET: secret,
    QUEUE: {
      idFromName: (name: string) => name,
      get: (name: unknown) => ({
        fetch: async (sent: Request) => {
          const { service } = object(Number(String(name).split(":")[1]));
          try {
            return await route(service, sent);
          } catch (error) {
            return failure(error);
          }
        },
      }),
    },
  };

  async function send(path: string, init: Parameters<typeof request>[1] = {}) {
    const response = await entry.fetch(request(path, init), env);
    for (const { state } of objects.values()) {
      await state.idle();
    }
    const text = await response.text();
    const body = (text === "" ? {} : JSON.parse(text)) as Record<string, unknown>;
    return { status: response.status, body };
  }

  function webhook(payload: unknown, event = "issues") {
    const body = JSON.stringify(payload);
    const signature = createHmac("sha256", secret).update(body).digest("hex");
    const headers = {
      "x-github-event": event,
      "x-hub-signature-256": `sha256=${signature}`,
    };
    return send("/webhook", { method: "POST", headers, body });
  }

  /** Registers `acme/app` and the host `laptop`, and answers the host's key. */
  async function setUp(id: number) {
    const prefix = `/installations/${id}`;
    const repo = `${prefix}/repos/acme/app`;
    const registered = await send(repo, { method: "PUT", token: userToken });
    assert.equal(registered.status, 200, JSON.stringify(registered.body));
    const checked = await send(`${prefix}/hosts`, {
      method: "POST",
      token: userToken,
      json: { name: "laptop" },
    });
    assert.equal(checked.status, 201, JSON.stringify(checked.body));
    return checked.body.key as string;
  }

  async function connect(id: number, key: string): Promise<FakeSocket> {
    const answer = await send(`/installations/${id}/hosts/connect`, {
      token: key,
      headers: { upgrade: "websocket" },
    });
    assert.equal(answer.status, 200);
    const w = object(id);
    const socket = w.state.accepted.at(-1)!.socket;
    const hello = { type: "hello", slots: { claude: 1 } };
    await w.service.message(socket, JSON.stringify(hello));
    await w.state.idle();
    return socket;
  }

  return { object, send, webhook, setUp, connect };
}

const labeled = (installation: number, number = 5) => ({
  action: "labeled",
  installation: { id: installation },
  sender: { login: "ann" },
  repository: { full_name: "acme/app", owner: { id: ownerId } },
  issue: { number, labels: [{ name: "scope" }] },
  label: { name: "scope" },
});

describe("one Worker, many installations", () => {
  it("carries a job of an installation from its webhook to done", async () => {
    const d = deployment();
    const key = await d.setUp(42);
    const queued = await d.webhook(labeled(42));
    assert.deepEqual([queued.status, queued.body.state], [202, "queued"]);
    const socket = await d.connect(42, key);
    assert.deepEqual(jobIds(socket), [queued.body.id]);
    const job = `/installations/42/jobs/${queued.body.id as string}`;
    const token = await d.send(`${job}/token`, { method: "POST", token: key });
    assert.equal(token.status, 200, JSON.stringify(token.body));
    const mints = d.object(42).deps.calls.filter((call) =>
      call.url === "/app/installations/42/access_tokens");
    assert.deepEqual(mints.at(-1)?.body, { repositories: ["app"] });
    const done = await d.send(`${job}/done`, {
      method: "POST",
      token: key,
      json: { result: "routed" },
    });
    assert.deepEqual(done.body, { state: "done" });
  });

  it("keeps two installations with the same names apart", async () => {
    const d = deployment();
    const first = await d.setUp(42);
    const second = await d.setUp(43);
    const queued = await d.webhook(labeled(42));
    const socket = await d.connect(42, first);
    const other = await d.connect(43, second);
    assert.deepEqual(jobIds(socket), [queued.body.id]);
    assert.deepEqual(jobIds(other), []);

    // A host key is valid in its own installation only.
    const wrong = await d.send("/installations/43/status", { token: first });
    assert.deepEqual([wrong.status, wrong.body.code], [401, "HOST_KEY_INVALID"]);
    const job = `/installations/43/jobs/${queued.body.id as string}`;
    const token = await d.send(`${job}/token`, { method: "POST", token: second });
    assert.equal(token.body.code, "JOB_NOT_YOURS");

    const status = await d.send("/installations/43/status", { token: second });
    assert.deepEqual(status.body.jobs, []);
    assert.deepEqual(status.body.records, []);
    assert.equal((status.body.hosts as unknown[]).length, 1);

    // Removing a repository in one leaves the other's registration.
    await d.send("/installations/43/repos/acme/app",
      { method: "DELETE", token: userToken });
    const listed = await d.send("/installations/42/repos", { token: userToken });
    assert.equal((listed.body.repos as unknown[]).length, 1);
  });

  it("stores nothing for an installation that registered nothing", async () => {
    const d = deployment();
    const push = {
      installation: { id: 44 },
      repository: { full_name: "acme/app", default_branch: "main" },
      ref: "refs/heads/main",
    };
    for (const [payload, event] of [[labeled(44), "issues"], [push, "push"]] as const) {
      const answer = await d.webhook(payload, event);
      assert.deepEqual([answer.status, answer.body.state], [200, "ignored"]);
    }
    assert.equal(d.object(44).state.storage.data.size, 0);
  });

  it("serves only a registered Assignee, without reading GitHub", async () => {
    const d = deployment();
    const key = await d.setUp(42);
    const send = (assignee: number) => d.send("/installations/42/jobs", {
      method: "POST",
      token: key,
      json: { repo: "acme/app", issue: 1, stage: "shape", assignee },
    });
    const before = d.object(42).deps.calls.length;
    assert.equal((await send(7)).body.code, "ASSIGNEE_NOT_SERVED");
    assert.equal(d.object(42).deps.calls.length, before);
    assert.equal((await send(ownerId)).body.state, "queued");
  });
});

describe("a user's installations", () => {
  /** GitHub for the entry's own reads: the user and the installations they reach. */
  function reaches(ids: number[]) {
    return mock.method(globalThis, "fetch", (input: string) => {
      const { pathname } = new URL(input);
      const installations = ids.map((id) =>
        ({ id, account: { login: `acme${id}`, type: "User" } }));
      return Promise.resolve(Response.json(pathname === "/user"
        ? { id: ownerId, login: "ann" }
        : { installations }));
    });
  }

  it("lists only those holding the user's registrations or hosts", async () => {
    const d = deployment();
    await d.setUp(43);
    const github = reaches([44, 43]);
    try {
      const answer = await d.send("/installations", { token: userToken });
      assert.deepEqual(answer.body, {
        installations: [{
          id: 43,
          account: { login: "acme43", type: "User" },
          repos: ["acme/app"],
          hosts: ["laptop"],
        }],
        complete: true,
      });
    } finally {
      github.mock.restore();
    }
  });

  it("asks at most 30 installations and says when there are more", async () => {
    const d = deployment();
    const github = reaches(Array.from({ length: 31 }, (_, i) => 100 + i));
    try {
      const answer = await d.send("/installations", { token: userToken });
      assert.deepEqual(answer.body, { installations: [], complete: false });
      assert.equal(github.mock.callCount(), 2);
    } finally {
      github.mock.restore();
    }
  });

  it("needs a user token, and nobody else may ask an installation", async () => {
    const d = deployment();
    const none = await d.send("/installations");
    assert.equal(none.body.code, "USER_TOKEN_MISSING");
    const mine = await d.send("/installations/42/mine", {
      headers: { "x-nibfin-user": String(ownerId) },
    });
    assert.equal(mine.status, 404);
  });

  it("fails when an installation cannot be read or GitHub names no account", async () => {
    const deps = (installations: unknown[]) => fakeDeps({
      "GET /user": { status: 200, body: { id: ownerId, login: "ann" } },
      "GET /user/installations": { status: 200, body: { installations } },
    });
    const asked = () => request("/installations", { token: userToken });
    const failing = () => Promise.resolve(new Response(null, { status: 500 }));
    await assert.rejects(
      myInstallations(
        deps([{ id: 42, account: { login: "a", type: "User" } }]), asked(), failing),
      { code: "WORKER_FAILED" },
    );
    await assert.rejects(
      myInstallations(deps([{ id: 42 }]), asked(), failing),
      { code: "GITHUB_UNAVAILABLE" },
    );
  });
});
