import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import "./fake-cloudflare.test.ts";

const { default: worker, NibfinQueue, queueName } = await import("./index.ts");

const secret = "WEBHOOK-SECRET-VALUE";

function fakeEnv() {
  const forwarded: Request[] = [];
  const names: string[] = [];
  const env = {
    QUEUE: {
      idFromName: (name: string) => {
        names.push(name);
        return `id:${name}`;
      },
      get: (id: unknown) => ({
        fetch: (request: Request) => {
          forwarded.push(request);
          return Promise.resolve(new Response(`to ${String(id)}`));
        },
      }),
    },
    NIBFIN_OWNER: "ann",
    NIBFIN_OWNER_ID: "100",
    NIBFIN_OWNER_TYPE: "User",
    NIBFIN_APP_CLIENT_ID: "Iv1.client",
    NIBFIN_APP_PRIVATE_KEY: "KEY",
    NIBFIN_WEBHOOK_SECRET: secret,
  };
  return { env, forwarded, names };
}

const body = '{"action":"opened"}';
const signature = `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;

const webhook = (header: string | undefined, method = "POST") =>
  new Request("https://w.example/webhook", {
    method,
    headers: {
      "x-github-event": "issues",
      ...(header === undefined ? {} : { "x-hub-signature-256": header }),
    },
    body: method === "POST" ? body : undefined,
  });

let logMock: ReturnType<typeof mock.method>;

beforeEach(() => {
  logMock = mock.method(console, "log", () => undefined);
});

afterEach(() => {
  logMock.mock.restore();
});

describe("Worker entry", () => {
  it("exports the queue object for the binding", () => {
    assert.equal(typeof NibfinQueue, "function");
  });

  it("forwards a correctly signed webhook to the one queue object", async () => {
    const { env, forwarded, names } = fakeEnv();
    const response = await worker.fetch(webhook(signature), env);
    assert.equal(await response.text(), `to id:${queueName}`);
    assert.deepEqual(names, [queueName]);
    assert.equal(forwarded.length, 1);
    assert.equal(await forwarded[0].text(), body);
    assert.equal(forwarded[0].headers.get("x-github-event"), "issues");
  });

  it("answers 401 for a missing or wrong signature and forwards nothing", async () => {
    for (const header of [undefined, "sha256=00", signature.replace(/.$/, "0")]) {
      const { env, forwarded } = fakeEnv();
      const response = await worker.fetch(webhook(header), env);
      assert.equal(response.status, 401);
      const answer = (await response.json()) as { code: string };
      assert.equal(answer.code, "WEBHOOK_SIGNATURE_INVALID");
      assert.equal(forwarded.length, 0);
    }
  });

  it("takes webhooks only by POST", async () => {
    const { env } = fakeEnv();
    const response = await worker.fetch(webhook(signature, "GET"), env);
    assert.equal(response.status, 405);
  });

  it("forwards every other request as it is", async () => {
    const { env, forwarded } = fakeEnv();
    const request = new Request("https://w.example/live");
    await worker.fetch(request, env);
    assert.equal(forwarded[0], request);
  });

  it("answers a missing setting before anything else", async () => {
    const { env, forwarded } = fakeEnv();
    const response = await worker.fetch(webhook(signature), {
      ...env,
      NIBFIN_WEBHOOK_SECRET: undefined,
    });
    assert.equal(response.status, 500);
    assert.equal(forwarded.length, 0);
  });

  it("forwards only the App maintenance paths when the App key is missing", async () => {
    for (const key of [undefined, ""]) {
      const { env, forwarded } = fakeEnv();
      const keyless = { ...env, NIBFIN_APP_PRIVATE_KEY: key };
      for (const path of ["/app/status", "/app/sync"]) {
        await worker.fetch(new Request(`https://w.example${path}`), keyless);
      }
      assert.equal(forwarded.length, 2);
      for (const path of ["/live", "/hosts", "/repos", "/app"]) {
        const request = new Request(`https://w.example${path}`);
        const response = await worker.fetch(request, keyless);
        assert.equal(response.status, 500);
        const answer = (await response.json()) as { code: string; message: string };
        assert.equal(answer.code, "WORKER_CONFIG_MISSING");
        assert.equal(answer.message, "NIBFIN_APP_PRIVATE_KEY is not set");
      }
      const hook = await worker.fetch(webhook(signature), keyless);
      assert.equal(hook.status, 500);
      assert.equal(forwarded.length, 2);
    }
  });
});
