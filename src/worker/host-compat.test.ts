// A new Worker must work with the hosts of the latest release, which users upgrade on
// their own time (Proposal R8.39). This drives the Worker through its entry with only
// the messages and paths recorded from such a host, and checks the fields that host
// reads in each answer. The record is data on purpose: nothing here comes from
// `src/host`, so a change to the host does not move it.
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { after, afterEach, before, beforeEach, describe, it, mock } from "node:test";
import "./fake-cloudflare.test.ts";
import { settingRoutes, userToken } from "./drive-worker.test.ts";
import {
  appKey,
  FakeResponsePair,
  type FakeSocket,
  FakeState,
  fakeWorker,
  installationRoutes,
  ownerId,
  request,
} from "./fake-worker.test.ts";
import { failure } from "./http.ts";
import { route } from "./routes.ts";

const { default: entry, NibfinQueue } = await import("./index.ts");

interface Call {
  method: string;
  path: string;
  body?: Record<string, unknown>;
}

type Fields = Record<string, unknown>;

interface Recorded {
  recordedFrom: string;
  hello: string;
  alive: string;
  base: string;
  calls: Record<
    "connect" | "token" | "done" | "stopAck" | "wake" | "verifyWake", Call>;
  answers: Record<
    "job" | "issueJob" | "agentJob" | "verifyJob" | "token" | "done" | "stop", Fields>;
}

const recorded = JSON.parse(readFileSync(
  new URL("./host-protocol/main-f03bfe2.json", import.meta.url), "utf8")) as Recorded;

const installation = 42;
const base = recorded.base.replace("{installation}", String(installation));
const secret = "WEBHOOK-SECRET-VALUE";
const { answers, calls } = recorded;

const globals = globalThis as unknown as { WebSocketRequestResponsePair?: unknown };
const original = globals.WebSocketRequestResponsePair;

before(() => {
  globals.WebSocketRequestResponsePair = FakeResponsePair;
});

after(() => {
  globals.WebSocketRequestResponsePair = original;
});

let logMock: ReturnType<typeof mock.method>;

beforeEach(() => {
  logMock = mock.method(console, "log", () => undefined);
});

afterEach(() => {
  logMock.mock.restore();
});

/**
 * Every field of `example` is in `actual` with the same kind of value, and a message
 * keeps its `type`. A Worker may add fields, which a host of the record ignores.
 */
function reads(actual: unknown, example: unknown, at = "answer"): void {
  const kind = (value: unknown) =>
    Array.isArray(value) ? "array" : value === null ? "null" : typeof value;
  assert.equal(kind(actual), kind(example), at);
  if (Array.isArray(example)) {
    for (const item of actual as unknown[]) {
      reads(item, example[0], `${at}[]`);
    }
  } else if (kind(example) === "object") {
    for (const [name, value] of Object.entries(example as Fields)) {
      const found = (actual as Fields)[name];
      reads(found, value, `${at}.${name}`);
      if (name === "type" || name === "state") {
        assert.equal(found, value, `${at}.${name}`);
      }
    }
  }
}

/** A deployment with the three App settings and one registered repository and host. */
async function deployment() {
  const worker = fakeWorker({
    routes: {
      ...installationRoutes(false, installation),
      ...settingRoutes(),
      "GET /user": { status: 200, body: { id: ownerId, login: "ann" } },
      "GET /installation/repositories": {
        status: 200,
        body: { total_count: 1, repositories: [{ full_name: "acme/app" }] },
      },
      "GET /users/nibfin-acme%5Bbot%5D": {
        status: 200,
        body: { login: "nibfin-acme[bot]", id: 7 },
      },
    },
  });
  const env = {
    NIBFIN_APP_CLIENT_ID: "Iv1.client",
    NIBFIN_APP_PRIVATE_KEY: appKey,
    NIBFIN_WEBHOOK_SECRET: secret,
    QUEUE: {
      idFromName: (name: string) => name,
      get: () => ({
        fetch: async (sent: Request) => {
          try {
            return await route(worker.service, sent);
          } catch (error) {
            return failure(error);
          }
        },
      }),
    },
  };

  async function send(path: string, init: Parameters<typeof request>[1] = {}) {
    const response = await entry.fetch(request(path, init), env);
    await worker.state.idle();
    const text = await response.text();
    const body = (text === "" ? {} : JSON.parse(text)) as Fields;
    return { status: response.status, body };
  }

  async function webhook(event: string, payload: Fields) {
    const body = JSON.stringify({
      installation: { id: installation },
      sender: { login: "ann" },
      ...payload,
    });
    const signature = createHmac("sha256", secret).update(body).digest("hex");
    const headers = {
      "x-github-event": event,
      "x-hub-signature-256": `sha256=${signature}`,
    };
    const answer = await send("/webhook", { method: "POST", headers, body });
    assert.equal(answer.status, 202, JSON.stringify(answer.body));
    return answer.body;
  }

  // `gh nibfin`, not the host, registers the repository and the host.
  const registered = await send(`${base}/repos/acme/app`,
    { method: "PUT", token: userToken });
  assert.equal(registered.status, 200, JSON.stringify(registered.body));
  const host = await send(`${base}/hosts`,
    { method: "POST", token: userToken, json: { name: "laptop" } });
  assert.equal(host.status, 201, JSON.stringify(host.body));
  const key = host.body.key as string;

  /** One of the host's recorded HTTP calls, for the job `id` where it names one. */
  const hostCall = (call: Call, id = "", headers?: Record<string, string>) =>
    send(`${base}${call.path.replace("{id}", id)}`,
      { method: call.method, token: key, json: call.body, headers });

  /** Connects as the recorded host does and sends its `hello`. */
  async function connect(): Promise<FakeSocket> {
    const answer = await hostCall(calls.connect, "", { upgrade: "websocket" });
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    const { socket } = worker.state.accepted.at(-1)!;
    await worker.service.message(socket, recorded.hello);
    await worker.state.idle();
    assert.equal(socket.closed, undefined);
    return socket;
  }

  return { env, webhook, call: hostCall, connect };
}

const labeled = {
  action: "labeled",
  repository: { full_name: "acme/app", owner: { id: ownerId } },
  issue: { number: 5, labels: [{ name: "scope" }], assignees: [{ id: ownerId }] },
  label: { name: "scope" },
};

const messages = (socket: FakeSocket, type: unknown) =>
  socket.messages().filter((message) => message.type === type);

describe(`a host of nibfin-core ${recorded.recordedFrom.slice(0, 7)}`, () => {
  it("has its sign of life answered by Cloudflare as it sends it", async () => {
    const state = new FakeState();
    const { env } = await deployment();
    new NibfinQueue(state, env);
    assert.deepEqual({ ...state.autoResponse },
      { request: recorded.alive, response: recorded.alive });
  });

  it("is offered the sign of life and carries a job from webhook to done", async () => {
    const d = await deployment();
    const queued = await d.webhook("issues", labeled);
    const socket = await d.connect();
    assert.ok(socket.sent.includes(recorded.alive));
    const [job, ...more] = messages(socket, answers.job.type);
    assert.deepEqual(more, []);
    assert.equal(job.id, queued.id);
    reads(job, { ...answers.job, ...answers.issueJob });

    const token = await d.call(calls.token, job.id as string);
    assert.equal(token.status, 200, JSON.stringify(token.body));
    reads(token.body, answers.token);
    // What the host accepts as a token, an expiry and the App bot.
    assert.match(token.body.token as string, /^[\x21-\x7e]+$/);
    assert.ok(!Number.isNaN(Date.parse(token.body.expires_at as string)));
    assert.match((token.body.bot as Fields).login as string, /\[bot\]$/);

    const done = await d.call(calls.done, job.id as string);
    assert.equal(done.status, 200);
    reads(done.body, answers.done);
  });

  it("has the wake it relays queued, and takes that agent job", async () => {
    const d = await deployment();
    const socket = await d.connect();
    const wake = await d.call(calls.wake);
    assert.equal(wake.status, 202, JSON.stringify(wake.body));
    const [job] = messages(socket, answers.job.type);
    assert.equal(job.id, wake.body.id);
    reads(job, { ...answers.job, ...answers.issueJob, ...answers.agentJob });
  });

  it("is told to stop a job, and its ack clears the notice", async () => {
    const d = await deployment();
    const first = await d.connect();
    const wake = await d.call(calls.verifyWake);
    assert.equal(wake.status, 202, JSON.stringify(wake.body));
    const [job] = messages(first, answers.job.type);
    assert.equal(job.id, wake.body.id);
    reads(job, { ...answers.job, ...answers.verifyJob });

    // A push to the default branch takes the stage's job back.
    await d.webhook("push", {
      ref: "refs/heads/main",
      after: "b".repeat(40),
      repository: { full_name: "acme/app", default_branch: "main" },
    });
    const stopped = (socket: FakeSocket) =>
      messages(socket, answers.stop.type).filter((stop) => stop.id === job.id);
    assert.equal(stopped(first).length, 1);
    reads(stopped(first)[0], answers.stop);

    // Until the ack, each `hello` brings the stop again.
    assert.equal(stopped(await d.connect()).length, 1);
    const ack = await d.call(calls.stopAck, job.id as string);
    assert.equal(ack.status, 200, JSON.stringify(ack.body));
    reads(ack.body, answers.done);
    assert.deepEqual(stopped(await d.connect()), []);
  });
});
