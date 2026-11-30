import assert from "node:assert/strict";
import { generateKeyPairSync, verify } from "node:crypto";
import { describe, it, mock } from "node:test";
import { fakeDeps, userConfig } from "./fake-worker.test.ts";
import {
  appIdentity,
  appJwt,
  botOf,
  hookConfig,
  installationToken,
  isActiveAdmin,
  isActiveMember,
  maxRetries,
  pkcs8Of,
  realDeps,
  updateHookConfig,
  userOf,
} from "./github.ts";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const pkcs1 = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
const pkcs8 = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const config = { ...userConfig, privateKey: pkcs1 };

function decode(part: string): unknown {
  return JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
}

function checkJwt(jwt: string, now: number) {
  const [header, payload, signature] = jwt.split(".");
  assert.deepEqual(decode(header), { alg: "RS256", typ: "JWT" });
  const seconds = Math.floor(now / 1000);
  assert.deepEqual(decode(payload), {
    iat: seconds - 60,
    exp: seconds + 540,
    iss: "Iv1.client",
  });
  const signed = Buffer.from(`${header}.${payload}`);
  assert.ok(verify("sha256", signed, publicKey, Buffer.from(signature, "base64url")));
}

describe("App JWT", () => {
  it("signs with a PKCS#1 key, a PKCS#8 key or escaped line breaks", async () => {
    const now = 1_700_000_000_123;
    checkJwt(await appJwt(config, now), now);
    checkJwt(await appJwt({ ...config, privateKey: pkcs8 }, now), now);
    const escaped = pkcs1.replace(/\n/g, "\\n");
    checkJwt(await appJwt({ ...config, privateKey: escaped }, now), now);
  });

  it("wraps PKCS#1 into the PKCS#8 that Node exports", () => {
    const der = privateKey.export({ type: "pkcs8", format: "der" });
    assert.deepEqual(Buffer.from(pkcs8Of(pkcs1)), der);
  });

  it("wraps a short key with a short DER length", () => {
    const tiny = [
      "-----BEGIN RSA PRIVATE KEY-----",
      btoa("ab"),
      "-----END RSA PRIVATE KEY-----",
    ].join("\n");
    const bytes = [...pkcs8Of(tiny)];
    assert.deepEqual(bytes.slice(0, 2), [0x30, 22]);
    assert.deepEqual(bytes.slice(-4), [0x04, 2, 0x61, 0x62]);
  });

  it("refuses a value that is not a usable key, without its content", async () => {
    for (const key of [
      "not a key",
      "-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----",
    ]) {
      await assert.rejects(appJwt({ ...config, privateKey: key }, 0), (error: Error) => {
        assert.equal((error as { code?: string }).code, "APP_KEY_INVALID");
        assert.ok(!error.message.includes(key));
        return true;
      });
    }
  });
});

describe("GitHub user and membership", () => {
  it("reads the token's user with the token", async () => {
    const user = { status: 200, body: { id: 7, login: "bob" } };
    const deps = fakeDeps({ "GET /user": user });
    assert.deepEqual(await userOf(deps, "gho_x"), { id: 7, login: "bob" });
    assert.equal(deps.calls[0].auth, "Bearer gho_x");
  });

  it("retries any error up to three times, then names the status", async () => {
    const deps = fakeDeps({
      "GET /user": [
        "network",
        { status: 502 },
        { status: 200, body: { id: 7, login: "b" } },
      ],
    });
    assert.equal((await userOf(deps, "t")).id, 7);
    assert.deepEqual(deps.waits, [1, 4]);
    const failing = fakeDeps({ "GET /user": { status: 503 } });
    await assert.rejects(userOf(failing, "t"), {
      status: 502,
      code: "GITHUB_UNAVAILABLE",
      message: "Reading the user failed (503)",
    });
    assert.equal(failing.calls.length, maxRetries + 1);
    assert.deepEqual(failing.waits, [1, 4, 9]);
    const stopped = fakeDeps({ "GET /user": { status: 500 } });
    stopped.wait = () => Promise.reject(new Error("stopped"));
    await assert.rejects(userOf(stopped, "t"), {
      message: "Reading the user failed (0)",
    });
    const offline = fakeDeps({ "GET /user": "network" });
    await assert.rejects(userOf(offline, "t"), {
      message: "Reading the user failed (0)",
    });
  });

  it("refuses a token GitHub refuses and an answer without a user", async () => {
    const refused = fakeDeps({ "GET /user": { status: 401 } });
    await assert.rejects(userOf(refused, "t"), { status: 401, code: "GH_TOKEN_INVALID" });
    for (const body of [{ id: "7", login: "b" }, null, undefined]) {
      const odd = fakeDeps({ "GET /user": { status: 200, body } });
      await assert.rejects(userOf(odd, "t"), { code: "GITHUB_UNAVAILABLE" });
    }
  });

  it("is a member only with an active membership", async () => {
    const path = "GET /user/memberships/orgs/acme";
    const member = (reply: { status: number; body?: unknown }) =>
      isActiveMember(fakeDeps({ [path]: reply }), "t", "acme");
    assert.equal(await member({ status: 200, body: { state: "active" } }), true);
    assert.equal(await member({ status: 200, body: { state: "pending" } }), false);
    const absent = fakeDeps({ [path]: { status: 404 } });
    assert.equal(await isActiveMember(absent, "t", "acme"), false);
    assert.equal(absent.calls.length, 1);
  });

  it("is an admin only with an active admin membership", async () => {
    const path = "GET /user/memberships/orgs/acme";
    const admin = (reply: { status: number; body?: unknown }) =>
      isActiveAdmin(fakeDeps({ [path]: reply }), "t", "acme");
    const body = (state: string, role: string) =>
      ({ status: 200, body: { state, role } });
    assert.equal(await admin(body("active", "admin")), true);
    assert.equal(await admin(body("active", "member")), false);
    assert.equal(await admin(body("active", "billing_manager")), false);
    assert.equal(await admin(body("pending", "admin")), false);
    assert.equal(await admin({ status: 404 }), false);
    assert.equal(await admin({ status: 200 }), false);
    await assert.rejects(admin({ status: 403 }), { code: "ORG_MEMBERSHIP_UNREADABLE" });
  });

  it("says when the token cannot read the membership", async () => {
    const path = "GET /user/memberships/orgs/acme";
    const member = (status: number) =>
      isActiveMember(fakeDeps({ [path]: { status } }), "t", "acme");
    await assert.rejects(member(403), {
      status: 403,
      code: "ORG_MEMBERSHIP_UNREADABLE",
    });
    await assert.rejects(member(500), {
      code: "GITHUB_UNAVAILABLE",
    });
  });
});

describe("installation tokens", () => {
  const installation = "GET /repos/acme/app/installation";
  const mint = "POST /app/installations/42/access_tokens";
  const token = { token: "ghs_x", expires_at: "2026-11-30T10:00:00Z" };

  const installed = { status: 200, body: { id: 42, app_slug: "nibfin-acme" } };

  it("mints a token for the one repository with the App JWT", async () => {
    const deps = fakeDeps({
      [installation]: installed,
      [mint]: { status: 201, body: { ...token, permissions: {} } },
    });
    assert.deepEqual(await installationToken(deps, config, "acme/app"), {
      ...token,
      slug: "nibfin-acme",
    });
    assert.deepEqual(deps.calls[1].body, { repositories: ["app"] });
    const jwt = deps.calls[0].auth?.replace("Bearer ", "") ?? "";
    checkJwt(jwt, deps.now());
  });

  it("answers 409 for a repository without the App", async () => {
    for (const reply of [{ status: 404 }, { status: 200, body: {} }]) {
      const deps = fakeDeps({ [installation]: reply });
      await assert.rejects(installationToken(deps, config, "acme/app"), {
        status: 409,
        code: "APP_NOT_INSTALLED",
      });
      assert.equal(deps.calls.length, 1);
    }
  });

  it("names an App GitHub refuses, an outage and a missing token", async () => {
    await assert.rejects(
      installationToken(
        fakeDeps({ [installation]: { status: 401 } }),
        config,
        "acme/app",
      ),
      { status: 500, code: "APP_AUTH_REJECTED" },
    );
    const outage = fakeDeps({
      [installation]: installed,
      [mint]: { status: 500 },
    });
    await assert.rejects(installationToken(outage, config, "acme/app"), {
      code: "GITHUB_UNAVAILABLE",
      message: "Minting the token failed (500)",
    });
    const empty = fakeDeps({
      [installation]: installed,
      [mint]: { status: 201, body: { token: "x" } },
    });
    await assert.rejects(installationToken(empty, config, "acme/app"), {
      code: "GITHUB_UNAVAILABLE",
      message: "GitHub returned no token",
    });
    const slugless = fakeDeps({
      [installation]: { status: 200, body: { id: 42 } },
      [mint]: { status: 201, body: token },
    });
    await assert.rejects(installationToken(slugless, config, "acme/app"), {
      status: 502,
      code: "GITHUB_UNAVAILABLE",
      message: "GitHub returned no App slug",
    });
    assert.equal(slugless.calls.length, 1);
  });
});

describe("the App bot", () => {
  const user = "GET /users/nibfin-acme%5Bbot%5D";

  it("reads <slug>[bot] with the installation token", async () => {
    const deps = fakeDeps({
      [user]: { status: 200, body: { login: "nibfin-acme[bot]", id: 7, type: "Bot" } },
    });
    assert.deepEqual(await botOf(deps, "ghs_x", "nibfin-acme"), {
      login: "nibfin-acme[bot]",
      id: 7,
    });
    assert.equal(deps.calls.length, 1);
    assert.equal(deps.calls[0].auth, "Bearer ghs_x");
  });

  it("answers 502 for a malformed answer, a refused token and an outage", async () => {
    const malformed = fakeDeps({ [user]: { status: 200, body: { login: "x" } } });
    await assert.rejects(botOf(malformed, "ghs_x", "nibfin-acme"), {
      status: 502,
      code: "GITHUB_UNAVAILABLE",
      message: "GitHub returned no App bot",
    });
    for (const status of [401, 500]) {
      const deps = fakeDeps({ [user]: { status } });
      await assert.rejects(botOf(deps, "ghs_x", "nibfin-acme"), {
        status: 502,
        code: "GITHUB_UNAVAILABLE",
        message: `Reading the App bot failed (${status})`,
      });
      assert.equal(deps.calls.length, 4);
    }
  });
});

describe("App webhook settings", () => {
  const hook = "/app/hook/config";

  it("checks the App and reads and writes its webhook with the JWT", async () => {
    const deps = fakeDeps({
      "GET /app": { status: 200, body: { slug: "nibfin", id: 7 } },
      [`GET ${hook}`]: { status: 200, body: { url: "https://w/webhook", secret: "s" } },
      [`PATCH ${hook}`]: { status: 200, body: {} },
    });
    assert.deepEqual(await appIdentity(deps, "JWT"), { slug: "nibfin", id: 7 });
    assert.deepEqual(await hookConfig(deps, "JWT"), {
      url: "https://w/webhook",
      secret: "s",
    });
    await updateHookConfig(deps, "JWT", { url: "https://w/webhook", secret: "s" });
    assert.deepEqual(
      deps.calls.map(({ method, url, auth }) => [method, url, auth]),
      [
        ["GET", "/app", "Bearer JWT"],
        ["GET", hook, "Bearer JWT"],
        ["PATCH", hook, "Bearer JWT"],
      ],
    );
    assert.deepEqual(deps.calls[2].body, { url: "https://w/webhook", secret: "s" });
  });

  it("refuses an App answer without a slug or id", async () => {
    const bodies = [
      { id: 7 },
      { slug: "nibfin" },
      { slug: 5, id: 7 },
      { slug: "nibfin", id: "7" },
      null,
    ];
    for (const body of bodies) {
      const deps = fakeDeps({ "GET /app": { status: 200, body } });
      await assert.rejects(appIdentity(deps, "JWT"), {
        status: 502,
        code: "GITHUB_UNAVAILABLE",
        message: "GitHub returned no App slug or id",
      });
    }
  });

  it("reads a webhook without a URL as null", async () => {
    for (const body of [{}, { url: 5 }, null]) {
      const deps = fakeDeps({ [`GET ${hook}`]: { status: 200, body } });
      assert.equal((await hookConfig(deps, "JWT")).url, null);
    }
  });

  it("names a refused App and an outage after the retries", async () => {
    for (const [run, what] of [
      [
        (deps: ReturnType<typeof fakeDeps>) => appIdentity(deps, "JWT"),
        "Reading the App",
      ],
      [(deps: ReturnType<typeof fakeDeps>) => hookConfig(deps, "JWT"),
        "Reading the App webhook"],
      [
        (deps: ReturnType<typeof fakeDeps>) =>
          updateHookConfig(deps, "JWT", { url: "u", secret: "s" }),
        "Updating the App webhook",
      ],
    ] as const) {
      const refused = fakeDeps({
        "GET /app": { status: 401 },
        [`GET ${hook}`]: { status: 401 },
        [`PATCH ${hook}`]: { status: 401 },
      });
      await assert.rejects(run(refused), { status: 500, code: "APP_AUTH_REJECTED" });
      const down = fakeDeps();
      await assert.rejects(run(down), {
        status: 502,
        code: "GITHUB_UNAVAILABLE",
        message: `${what} failed (500)`,
      });
      assert.equal(down.calls.length, maxRetries + 1);
    }
  });
});

describe("real platform", () => {
  it("uses the global fetch, waits and reads the clock", async () => {
    const fetched = mock.method(globalThis, "fetch", () =>
      Promise.resolve(new Response("{}")));
    try {
      const response = await realDeps.fetch("https://api.github.com/user");
      assert.equal(response.status, 200);
      assert.equal(fetched.mock.callCount(), 1);
    } finally {
      fetched.mock.restore();
    }
    await realDeps.wait(0);
    assert.ok(Math.abs(realDeps.now() - Date.now()) < 1000);
  });
});
