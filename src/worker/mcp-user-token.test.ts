// A user access token of the Nibfin App as the Bearer of `/mcp`. GitHub's token check and
// its other endpoints are fakes; no real token is checked.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import {
  body,
  call,
  harness,
  origin,
  rpc,
  tokenPath,
  whoami,
  type Harness,
} from "./fake-mcp.test.ts";
import type { Reply } from "./fake-worker.test.ts";

const { maxRetries } = await import("./github.ts");

const token = "ghu_direct-secret";
const checkPath = "POST /applications/Iv1.client/token";
const metadata = `resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`;
const basic = `Basic ${Buffer.from("Iv1.client:CLIENT-SECRET-VALUE").toString("base64")}`;

const checked = (change: object = {}): Reply => ({
  status: 200,
  body: {
    user: { id: 100, login: "ann" },
    app: { client_id: "Iv1.client" },
    expires_at: null,
    ...change,
  },
});

let logs: string[] = [];
let logMock: ReturnType<typeof mock.method>;
beforeEach(() => {
  logs = [];
  logMock = mock.method(console, "log", (line: string) => {
    logs.push(line);
  });
});
afterEach(() => logMock.mock.restore());

/** Nothing was kept, and neither secret was logged. */
function keptNothing(h: Harness) {
  assert.equal(h.storages.size, 0);
  for (const secret of [token, "CLIENT-SECRET-VALUE"]) {
    assert.ok(!logs.join().includes(secret), "logged");
  }
}

async function refused(h: Harness, bearer = token) {
  const answer = await rpc(h, bearer, whoami);
  assert.equal(answer.status, 401);
  assert.equal(answer.headers.get("www-authenticate"),
    `Bearer error="invalid_token", ${metadata}`);
  const text = await answer.text();
  assert.ok(!text.includes(token) && !text.includes("CLIENT-SECRET-VALUE"));
}

const gitHubCalls = (h: Harness) => h.deps.calls.map((c) => `${c.method} ${c.url}`);

describe("a Nibfin App user token on /mcp", () => {
  it("is checked with the App's credentials and serves the tools", async () => {
    const h = harness({
      [checkPath]: checked({ expires_at: "2999-01-01T00:00:00Z" }),
    });
    assert.deepEqual((await body(await rpc(h, token, call("ping")))).result, {});
    const who = await body(await rpc(h, token, whoami));
    const found = who.result as { structuredContent: object };
    assert.deepEqual(found.structuredContent, {
      login: "ann",
      installations: [{ id: 42, account: { login: "ann", type: "User" } }],
    });
    const [checks, others] = [true, false].map((wanted) =>
      h.deps.calls.filter((c) => c.url.startsWith("/applications/") === wanted));
    assert.equal(checks.length, 2);
    for (const check of checks) {
      assert.equal(check.auth, basic);
      assert.deepEqual(check.body, { access_token: token });
    }
    assert.ok(others.length > 0);
    assert.ok(others.every((c) => c.auth === `Bearer ${token}`));
    keptNothing(h);
  });

  it("gives the tools the user id of the check", async () => {
    const asked: string[] = [];
    const h = harness(
      { [checkPath]: checked({ user: { id: 7, login: "bob" } }) },
      {
        42: (request) => {
          asked.push(new URL(request.url).pathname);
          return Promise.resolve(Response.json({ state: "run_on_host" }));
        },
      },
    );
    await rpc(h, token, call("tools/call", {
      name: "host_upgrade",
      arguments: { installation: 42, host: "box", mode: "plan" },
    }));
    assert.deepEqual(asked, ["/installations/42/hosts/7/box/commands"]);
    keptNothing(h);
  });

  for (const [what, reply] of [
    ["another App's or an invalid token", { status: 404 }],
    ["an expired token", checked({ expires_at: "1970-01-01T00:00:00Z" })],
    ["a token with no user", checked({ user: null })],
    ["a user without a login", checked({ user: { id: 100 } })],
    ["another App's client id", checked({ app: { client_id: "Iv1.other" } })],
  ] as const) {
    it(`refuses ${what}`, async () => {
      const h = harness({ [checkPath]: reply });
      await refused(h);
      assert.deepEqual(gitHubCalls(h), [checkPath]);
      keptNothing(h);
    });
  }

  it("is 401 at once when a tool finds it refused", async () => {
    const h = harness({
      [checkPath]: checked(),
      "GET /user/installations": { status: 401 },
    });
    await refused(h);
    const calls = gitHubCalls(h);
    assert.ok(!calls.includes(tokenPath));
    // One run of the tool, with its retries, and no second one.
    assert.equal(calls.filter((c) => c === "GET /user/installations").length,
      maxRetries + 1);
    keptNothing(h);
  });

  it("counts the check's attempts in the request's subrequests", async () => {
    const failed: Reply = { status: 500 };
    const seen: string[] = [];
    const h = harness(
      {
        [checkPath]: [failed, failed, failed, checked()],
        "GET /repos/acme/app/installation": { status: 200, body: { id: 42 } },
      },
      {
        42: (request) => {
          seen.push(request.headers.get("nibfin-subrequests-used")!);
          return Promise.resolve(Response.json({ steps: [], hash: "h" }));
        },
      },
    );
    const init = { name: "init", arguments: { repo: "acme/app" } };
    await rpc(h, token, call("tools/call", init));
    // Four attempts of the check, the installation read and the object's own call.
    assert.deepEqual(seen, ["6"]);
    assert.deepEqual(h.deps.waits, [1, 4, 9]);
    keptNothing(h);
  });

  for (const [what, status, answered, code] of [
    ["GitHub fails", 500, 502, "GITHUB_UNAVAILABLE"],
    ["GitHub finds the request spammed", 422, 502, "GITHUB_UNAVAILABLE"],
    ["GitHub refuses the App", 401, 500, "APP_AUTH_REJECTED"],
  ] as const) {
    it(`does not call the token invalid when ${what}`, async () => {
      const h = harness({ [checkPath]: { status } });
      const answer = await rpc(h, token, whoami);
      assert.equal(answer.status, answered);
      assert.equal((await body(answer)).code, code);
      keptNothing(h);
    });
  }

  it("refuses other GitHub tokens without asking GitHub", async () => {
    const h = harness();
    for (const other of ["gho_secret", "ghp_secret", "ghs_secret"]) {
      await refused(h, other);
    }
    assert.deepEqual(h.deps.calls, []);
  });
});
