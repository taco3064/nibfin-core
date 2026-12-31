import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import "./fake-cloudflare.test.ts";

const { default: worker, NibfinQueue } = await import("./index.ts");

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
    NIBFIN_APP_CLIENT_ID: "Iv1.client",
    NIBFIN_APP_PRIVATE_KEY: "KEY",
    NIBFIN_WEBHOOK_SECRET: secret,
  };
  return { env, forwarded, names };
}

const body = '{"action":"opened","installation":{"id":42}}';
const sign = (text: string) =>
  `sha256=${createHmac("sha256", secret).update(text).digest("hex")}`;
const signature = sign(body);

const webhook = (header: string | undefined, method = "POST", text = body) =>
  new Request("https://w.example/webhook", {
    method,
    headers: {
      "x-github-event": "issues",
      ...(header === undefined ? {} : { "x-hub-signature-256": header }),
    },
    body: method === "POST" ? text : undefined,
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

  it("forwards a signed webhook to the object of its installation", async () => {
    const { env, forwarded, names } = fakeEnv();
    const response = await worker.fetch(webhook(signature), env);
    assert.equal(await response.text(), "to id:installation:42");
    assert.deepEqual(names, ["installation:42"]);
    assert.equal(forwarded.length, 1);
    assert.equal(new URL(forwarded[0].url).pathname, "/installations/42/webhook");
    assert.equal(await forwarded[0].text(), body);
    assert.equal(forwarded[0].headers.get("x-github-event"), "issues");
  });

  it("acknowledges and drops a webhook without an installation", async () => {
    for (const text of [
      "null",
      '{"action":"opened"}',
      '{"installation":{"id":"42"}}',
      '{"installation":{"id":0}}',
      '{"installation":{"id":1.5}}',
    ]) {
      const { env, forwarded, names } = fakeEnv();
      const response = await worker.fetch(webhook(sign(text), "POST", text), env);
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), {
        state: "ignored",
        code: "INSTALLATION_MISSING",
      });
      assert.equal(forwarded.length + names.length, 0);
    }
  });

  it("answers 400 for a signed body that is not JSON", async () => {
    const { env, forwarded } = fakeEnv();
    const response = await worker.fetch(webhook(sign("{"), "POST", "{"), env);
    assert.equal(response.status, 400);
    const answer = (await response.json()) as { code: string };
    assert.equal(answer.code, "WEBHOOK_PAYLOAD_INVALID");
    assert.equal(forwarded.length, 0);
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

  it("forwards a request to the object of the installation it names", async () => {
    const { env, forwarded, names } = fakeEnv();
    const url = "https://w.example/installations/7/status";
    const headers = { authorization: "Bearer x", "nibfin-subrequests-used": "0" };
    const request = new Request(url, { method: "POST", headers, body: "{}" });
    await worker.fetch(request, env);
    const [sent] = forwarded;
    assert.deepEqual([sent.method, sent.url], ["POST", url]);
    assert.equal(await sent.text(), "{}");
    assert.equal(sent.headers.get("authorization"), "Bearer x");
    // The entry's own count replaces the caller's.
    assert.equal(sent.headers.get("nibfin-subrequests-used"), "1");
    assert.deepEqual(names, ["installation:7"]);
  });

  it("answers 404 outside an installation and for a webhook under one", async () => {
    for (const path of [
      "/status",
      "/hosts",
      "/app/status",
      "/installations/0/status",
      "/installations/x/status",
      "/installations/12345678901234567/status",
      "/installations/7",
      "/installations/7/webhook",
    ]) {
      const { env, names } = fakeEnv();
      const init = { method: "POST", body };
      const request = new Request(`https://w.example${path}`, init);
      assert.equal((await worker.fetch(request, env)).status, 404, path);
      assert.equal(names.length, 0, path);
    }
  });

  it("answers /live itself with the build only", async () => {
    const commit = "0123456789abcdef0123456789abcdef01234567";
    const scope = globalThis as { NIBFIN_BUILD?: string };
    const { env, names } = fakeEnv();
    const live = async () =>
      (await worker.fetch(new Request("https://w.example/live"), env))
        .json() as Promise<unknown>;
    assert.deepEqual(await live(), { build: null });
    const got = await worker.fetch(new Request("https://w.example/live"), env);
    assert.equal(got.status, 200);
    assert.equal(got.headers.get("x-robots-tag"), "noindex");
    assert.equal(got.headers.get("content-type"), "application/json");
    assert.equal(got.headers.get("cache-control"), "no-store");
    scope.NIBFIN_BUILD = commit;
    try {
      assert.deepEqual(await live(), { build: commit });
    } finally {
      delete scope.NIBFIN_BUILD;
    }
    assert.equal(names.length, 0);
    const posted = new Request("https://w.example/live", { method: "POST" });
    assert.equal((await worker.fetch(posted, env)).status, 404);
  });

  it("redirects GET and HEAD on the root to the website, asking no object", async () => {
    const { env, names } = fakeEnv();
    for (const method of ["GET", "HEAD"]) {
      for (const path of ["/", "/?next=https://evil.example/"]) {
        const request = new Request(`https://w.example${path}`, { method });
        const response = await worker.fetch(request, env);
        assert.equal(response.status, 301, `${method} ${path}`);
        assert.equal(response.headers.get("location"), "https://nibfin.com/mcp/");
        assert.equal(await response.text(), "");
      }
    }
    assert.equal(names.length, 0);
  });

  it("answers 404 to other methods on the root and to an unknown path", async () => {
    const { env, names } = fakeEnv();
    for (const [method, path] of [
      ["POST", "/"],
      ["PUT", "/"],
      ["DELETE", "/"],
      ["OPTIONS", "/"],
      ["GET", "/unknown"],
    ]) {
      const request = new Request(`https://w.example${path}`, { method });
      const response = await worker.fetch(request, env);
      assert.equal(response.status, 404, `${method} ${path}`);
      const answer = (await response.json()) as { code: string };
      assert.equal(answer.code, "NOT_FOUND");
    }
    assert.equal(names.length, 0);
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
});
