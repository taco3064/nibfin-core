// A deployment that names one GitHub user (`NIBFIN_ONLY_USER`), as the preview Worker
// does: only the MCP paths and `GET /live` are served, and only that user signs in or
// uses a tool that needs an account. GitHub and the objects are fakes.
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import {
  body,
  call,
  callbackPath,
  codeFor,
  consented,
  exchange,
  form,
  harness,
  origin,
  refresh,
  registered,
  rpc,
  signedIn,
  whoami,
  type Harness,
} from "./fake-mcp.test.ts";
import type { Reply } from "./fake-worker.test.ts";

const { default: worker } = await import("./index.ts");

// The harness signs in the user 100.
const itsUser = "100";
const otherUser = "7";
const metadata = `resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`;
const userToken = "ghu_direct-secret";
const checkPath = "POST /applications/Iv1.client/token";
const checked: Reply = {
  status: 200,
  body: {
    user: { id: 100, login: "ann" },
    app: { client_id: "Iv1.client" },
    expires_at: null,
  },
};

let logMock: ReturnType<typeof mock.method>;
beforeEach(() => {
  logMock = mock.method(console, "log", () => undefined);
});
afterEach(() => {
  mock.restoreAll();
  logMock.mock.restore();
});

/** Limits `h` to the user `id`, or to the text given. */
const limit = (h: Harness, id: string) =>
  Object.assign(h.env, { NIBFIN_ONLY_USER: id });

/** The Worker's entry over `h`, with GitHub faked for the entry too. */
function enter(h: Harness, path: string, init: RequestInit = {}) {
  mock.method(globalThis, "fetch", h.deps.fetch);
  return worker.fetch(new Request(`${origin}${path}`, init), h.env);
}

/** The names of the objects asked for from here on. */
function objectsAsked(h: Harness): string[] {
  const names: string[] = [];
  mock.method(h.env.QUEUE, "idFromName", (name: string) => {
    names.push(name);
    return name;
  });
  return names;
}

function invalidToken(response: Response) {
  assert.equal(response.status, 401);
  assert.equal(response.headers.get("www-authenticate"),
    `Bearer error="invalid_token", ${metadata}`);
}

const webhookRequest = () => {
  const text = '{"action":"opened","installation":{"id":42}}';
  const signature = createHmac("sha256", "HOOK").update(text).digest("hex");
  return {
    method: "POST",
    headers: {
      "x-github-event": "issues",
      "x-hub-signature-256": `sha256=${signature}`,
    },
    body: text,
  };
};

const asUser = { headers: { authorization: `Bearer ${userToken}` } };

const otherPaths: [string, RequestInit][] = [
  ["/webhook", webhookRequest()],
  ["/installations", asUser],
  ["/installations/42/status", asUser],
  ["/installations/42/hosts/connect", asUser],
  ["/installed?repo=acme/app", asUser],
  ["/exclusion?repo=acme/app&issue=1", asUser],
  ["/exclusion", { method: "POST", ...asUser }],
  ["/usage", asUser],
  ["/live", { method: "POST" }],
  ["/", {}],
  ["/", { method: "HEAD" }],
];

describe("the entry of a deployment that names one user", () => {
  it("answers 404 to every other path, asking no object and no GitHub", async () => {
    const h = harness();
    limit(h, itsUser);
    const asked = objectsAsked(h);
    for (const [path, init] of otherPaths) {
      const answer = await enter(h, path, init);
      assert.equal(answer.status, 404, path);
      assert.equal((await body(answer)).code, "NOT_FOUND", path);
    }
    assert.deepEqual(asked, []);
    assert.deepEqual(h.deps.calls, []);
  });

  it("serves the discovery documents, the MCP paths and GET /live", async () => {
    const h = harness();
    limit(h, ` ${itsUser} `);
    for (const path of [
      "/live",
      "/.well-known/oauth-protected-resource",
      "/.well-known/oauth-protected-resource/mcp",
      "/.well-known/oauth-authorization-server",
    ]) {
      assert.equal((await enter(h, path)).status, 200, path);
    }
    const registration = await enter(h, "/oauth/register", {
      method: "POST",
      body: JSON.stringify({ redirect_uris: ["https://claude.ai/cb"] }),
    });
    assert.equal(registration.status, 201);
    assert.equal((await enter(h, "/mcp")).status, 405);
    assert.equal((await enter(h, "/oauth/token")).status, 405);
  });

  it("answers a request without a sign-in as before", async () => {
    const h = harness();
    limit(h, otherUser);
    const post = (message: object) =>
      enter(h, "/mcp", { method: "POST", body: JSON.stringify(message) });
    assert.equal((await post(call("initialize"))).status, 200);
    const refused = await post(whoami);
    assert.equal(refused.status, 401);
    assert.equal(refused.headers.get("www-authenticate"), `Bearer ${metadata}`);
  });
});

describe("the one user of a deployment", () => {
  it("signs in, refreshes and calls a tool", async () => {
    const h = harness();
    limit(h, itsUser);
    const tokens = await signedIn(h);
    assert.equal((await rpc(h, tokens.access, whoami)).status, 200);
    assert.equal((await refresh(h, tokens.clientId, tokens.refresh)).status, 200);
  });

  it("calls a tool with a user access token of the App", async () => {
    const h = harness({ [checkPath]: checked });
    limit(h, itsUser);
    const answer = await body(await rpc(h, userToken, whoami));
    assert.ok(answer.result);
  });
});

describe("another user on a deployment that names one", () => {
  it("is refused at the client, and no grant is stored", async () => {
    const h = harness();
    limit(h, otherUser);
    const { state, cookie } = await consented(h, await registered(h));
    const asked = objectsAsked(h);
    const answer = await h.send(callbackPath(state), { headers: { cookie } });
    assert.equal(answer.status, 302);
    const to = new URL(answer.headers.get("location")!);
    assert.equal(to.searchParams.get("error"), "access_denied");
    assert.equal(to.searchParams.get("state"), "client-state");
    assert.equal(to.searchParams.get("iss"), origin);
    assert.equal(to.searchParams.get("code"), null);
    assert.match(answer.headers.get("set-cookie")!, /Max-Age=0/);
    assert.deepEqual(asked, []);
    assert.equal(h.storages.size, 0);
  });

  it("gets 401 for an access token on every method, with nothing asked", async () => {
    const h = harness();
    const tokens = await signedIn(h);
    limit(h, otherUser);
    const asked = objectsAsked(h);
    const before = h.deps.calls.length;
    for (const message of [call("initialize"), call("ping"), whoami, "not JSON"]) {
      invalidToken(await rpc(h, tokens.access, message));
    }
    assert.deepEqual(asked, []);
    assert.equal(h.deps.calls.length, before);
  });

  it("gets 401 for an App user token after GitHub's check alone", async () => {
    const h = harness({ [checkPath]: checked });
    limit(h, otherUser);
    const asked = objectsAsked(h);
    for (const message of [call("ping"), whoami]) {
      invalidToken(await rpc(h, userToken, message));
    }
    assert.deepEqual(asked, []);
    assert.deepEqual(h.deps.calls.map((c) => `${c.method} ${c.url}`),
      [checkPath, checkPath]);
  });

  it("gets invalid_grant for a code or refresh token, with no object asked", async () => {
    const h = harness();
    const tokens = await signedIn(h);
    const code = await codeFor(h, tokens.clientId);
    limit(h, otherUser);
    const asked = objectsAsked(h);
    for (const extra of [{}, { resource: `${origin}/mcp` }]) {
      for (const answer of [
        await exchange(h, tokens.clientId, code, extra),
        await refresh(h, tokens.clientId, tokens.refresh, extra),
      ]) {
        assert.equal(answer.status, 400);
        assert.equal((await body(answer)).error, "invalid_grant");
      }
    }
    for (const token of [tokens.access, tokens.refresh]) {
      const answer = await h.send("/oauth/revoke", form({ token }));
      assert.equal(answer.status, 200);
      assert.deepEqual(await body(answer), {});
    }
    assert.deepEqual(asked, []);
  });
});

describe("a setting that is no user id", () => {
  for (const value of ["", "  ", "0", "-1", "ann", "100,7", "1".repeat(17)]) {
    it(`refuses every path: ${JSON.stringify(value)}`, async () => {
      const h = harness();
      limit(h, value);
      const asked = objectsAsked(h);
      for (const [path, init] of [
        ...otherPaths,
        ["/live", {}],
        ["/mcp", { method: "POST", body: JSON.stringify(call("ping")) }],
        ["/.well-known/oauth-authorization-server", {}],
      ] as [string, RequestInit][]) {
        const answer = await enter(h, path, init);
        assert.equal(answer.status, 500, path);
        assert.deepEqual(await body(answer), {
          code: "WORKER_CONFIG_MISSING",
          message: "NIBFIN_ONLY_USER is not set to a GitHub user id",
        });
      }
      assert.deepEqual(asked, []);
    });
  }
});

describe("a deployment that names no user", () => {
  it("hands a signed webhook to its installation's object", async () => {
    const h = harness({}, {
      42: () => Promise.resolve(new Response("queued")),
    });
    const answer = await enter(h, "/webhook", webhookRequest());
    assert.equal(await answer.text(), "queued");
  });
});
