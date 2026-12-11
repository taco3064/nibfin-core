import assert from "node:assert/strict";
import { generateKeyPairSync, verify } from "node:crypto";
import { describe, it, mock } from "node:test";
import { appJwt, pkcs8Of } from "./app-jwt.ts";
import { appConfig, fakeDeps, type Reply } from "./fake-worker.test.ts";
import {
  appSlug,
  botOf,
  installationAccount,
  installationToken,
  maxListPages,
  maxTokenRepos,
  stageToken,
} from "./github-app.ts";
import {
  maxInstallationPages,
  membershipOf,
  reachesInstallation,
  userOf,
} from "./github-user.ts";
import { call, maxRetries, realDeps } from "./github.ts";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const pkcs1 = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
const pkcs8 = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const config = { ...appConfig, privateKey: pkcs1 };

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
    await assert.rejects(userOf(refused, "t"), {
      status: 401,
      code: "USER_TOKEN_INVALID",
    });
    for (const body of [{ id: "7", login: "b" }, null, undefined]) {
      const odd = fakeDeps({ "GET /user": { status: 200, body } });
      await assert.rejects(userOf(odd, "t"), { code: "GITHUB_UNAVAILABLE" });
    }
  });

  it("reads the membership, or none for a user outside the organization", async () => {
    const path = "GET /user/memberships/orgs/acme";
    const read = (reply: Reply) =>
      membershipOf(fakeDeps({ [path]: reply }), "t", "acme");
    const body = { state: "active", role: "admin" };
    assert.deepEqual(await read({ status: 200, body }), body);
    const absent = fakeDeps({ [path]: { status: 404 } });
    assert.equal(await membershipOf(absent, "t", "acme"), undefined);
    assert.equal(absent.calls.length, 1);
  });

  it("says when the token cannot read the membership", async () => {
    const path = "GET /user/memberships/orgs/acme";
    const member = (status: number) =>
      membershipOf(fakeDeps({ [path]: { status } }), "t", "acme");
    await assert.rejects(member(403), {
      status: 403,
      code: "ORG_MEMBERSHIP_UNREADABLE",
    });
    await assert.rejects(member(500), {
      code: "GITHUB_UNAVAILABLE",
    });
  });
});

describe("installations of a user", () => {
  const path = "GET /user/installations";
  const listed = (ids: unknown[]): Reply =>
    ({ status: 200, body: { installations: ids.map((id) => ({ id })) } });
  const full = (from: number) =>
    listed(Array.from({ length: 100 }, (_, i) => from + i));

  it("reads pages until it finds the installation", async () => {
    const deps = fakeDeps({ [path]: [full(100), listed([42])] });
    assert.equal(await reachesInstallation(deps, "ghu_t", 42), true);
    assert.deepEqual(deps.calls.map((call) => call.query), [
      "?per_page=100&page=1",
      "?per_page=100&page=2",
    ]);
  });

  it("stops at a short page and at the page bound", async () => {
    const short = fakeDeps({ [path]: listed([1]) });
    assert.equal(await reachesInstallation(short, "ghu_t", 42), false);
    assert.equal(short.calls.length, 1);
    const long = fakeDeps({ [path]: full(100) });
    assert.equal(await reachesInstallation(long, "ghu_t", 42), false);
    assert.equal(long.calls.length, maxInstallationPages);
  });

  it("answers 401 for a refused token and 502 for no list", async () => {
    const refused = fakeDeps({ [path]: { status: 401 } });
    await assert.rejects(reachesInstallation(refused, "ghu_t", 42), {
      status: 401,
      code: "USER_TOKEN_INVALID",
    });
    const odd = fakeDeps({ [path]: { status: 200, body: {} } });
    await assert.rejects(reachesInstallation(odd, "ghu_t", 42), {
      code: "GITHUB_UNAVAILABLE",
    });
  });
});

describe("the App's slug", () => {
  it("fails for an App answer without one", async () => {
    const deps = fakeDeps({ "GET /app": { status: 200, body: {} } });
    await assert.rejects(appSlug(deps, config), { code: "GITHUB_UNAVAILABLE" });
  });
});

describe("an installation's account", () => {
  const path = "GET /app/installations/42";

  it("is read with the App JWT", async () => {
    const account = { id: 7, login: "acme", type: "Organization" };
    const permissions = { workflows: "write" };
    const url = "https://github.com/organizations/acme/settings/installations/42";
    const full = { account, permissions, html_url: url };
    const deps = fakeDeps({ [path]: { status: 200, body: full } });
    const read = await installationAccount(deps, config, 42);
    const none = { suspended_at: null, permissions, htmlUrl: url };
    assert.deepEqual(read, { ...account, ...none });
    assert.match(deps.calls[0].auth ?? "", /^Bearer ey/);
    const since = "2026-12-10T00:00:00Z";
    const body = { account, suspended_at: since };
    const suspended = fakeDeps({ [path]: { status: 200, body } });
    const answer = await installationAccount(suspended, config, 42);
    assert.equal(answer.suspended_at, since);
  });

  it("answers 404 for an unknown installation without a retry", async () => {
    const deps = fakeDeps({ [path]: { status: 404 } });
    await assert.rejects(installationAccount(deps, config, 42), {
      status: 404,
      code: "INSTALLATION_UNKNOWN",
    });
    assert.equal(deps.calls.length, 1);
  });

  it("names a refused App, an outage and an answer without an account", async () => {
    for (const [reply, code] of [
      [{ status: 401 }, "APP_AUTH_REJECTED"],
      [{ status: 503 }, "GITHUB_UNAVAILABLE"],
      [{ status: 200, body: {} }, "GITHUB_UNAVAILABLE"],
      [{ status: 200, body: { account: { id: 7, login: "a" } } }, "GITHUB_UNAVAILABLE"],
    ] as const) {
      const deps = fakeDeps({ [path]: reply });
      await assert.rejects(installationAccount(deps, config, 42), { code });
    }
  });
});

describe("installation tokens", () => {
  const installation = "GET /repos/acme/app/installation";
  const mint = "POST /app/installations/42/access_tokens";
  const listing = "GET /installation/repositories";
  const token = { token: "ghs_x", expires_at: "2026-11-30T10:00:00Z" };
  const wide = { status: 201, body: { token: "ghs_wide", expires_at: "x" } };
  const final = { status: 201, body: { ...token, permissions: {} } };

  const installed = { status: 200, body: { id: 42, app_slug: "nibfin-acme" } };

  /** One listing page holding `names` (`owner/name`) out of `total`. */
  const page = (names: string[], total = names.length) => ({
    status: 200,
    body: {
      total_count: total,
      repositories: names.map((fullName, index) => ({
        id: index + 1,
        name: fullName.split("/")[1],
        full_name: fullName,
      })),
    },
  });

  /** `count` names `acme/r000`, `acme/r001`, ... from `from` on. */
  const numbered = (from: number, count: number) =>
    Array.from({ length: count }, (_, i) => `acme/r${String(from + i).padStart(3, "0")}`);

  const routes = (pages: Reply | Reply[]) => ({
    [installation]: installed,
    [mint]: [wide, final],
    [listing]: pages,
  });

  const listingCalls = (deps: ReturnType<typeof fakeDeps>) =>
    deps.calls.filter((c) => c.url === "/installation/repositories");

  it("mints for the job's repository with the App JWT", async () => {
    const deps = fakeDeps(routes(page(["acme/app"])));
    const own = await installationToken(deps, config, 42, "acme/app", ["acme/app"]);
    assert.deepEqual(own, {
      ...token,
      slug: "nibfin-acme",
      repos: 1,
    });
    assert.equal(deps.calls[1].body, undefined);
    assert.equal(deps.calls[2].auth, "Bearer ghs_wide");
    assert.equal(deps.calls[2].query, "?per_page=100&page=1");
    assert.deepEqual(deps.calls[3].body, { repositories: ["app"] });
    for (const index of [0, 1, 3]) {
      checkJwt(deps.calls[index].auth?.replace("Bearer ", "") ?? "", deps.now());
    }
  });

  it("adds the registered repositories of the same installation only", async () => {
    const deps = fakeDeps(
      routes(page(["acme/Beta", "acme/app", "acme/unregistered", "acme/b", "bob/x"])),
    );
    const registered = ["acme/app", "ACME/beta", "acme/b", "other/b", "acme/gone"];
    const minted = await installationToken(deps, config, 42, "acme/app", registered);
    assert.equal(minted.repos, 3);
    assert.equal(minted.limited, undefined);
    assert.deepEqual(deps.calls.at(-1)?.body, { repositories: ["app", "b", "Beta"] });
  });

  it("keeps a job repository that is no longer registered", async () => {
    const deps = fakeDeps(routes(page(["Acme/App", "acme/b"])));
    const minted = await installationToken(deps, config, 42, "acme/app", ["acme/b"]);
    assert.equal(minted.repos, 2);
    assert.deepEqual(deps.calls.at(-1)?.body, { repositories: ["app", "b"] });
    const alone = fakeDeps(routes(page(["acme/app"])));
    await installationToken(alone, config, 42, "acme/app", []);
    assert.deepEqual(alone.calls.at(-1)?.body, { repositories: ["app"] });
  });

  it("skips listed entries without a name or full name", async () => {
    const deps = fakeDeps(
      routes({
        status: 200,
        body: {
          total_count: 3,
          repositories: [{ name: "r2" }, null, page(["acme/r1"]).body.repositories[0]],
        },
      }),
    );
    const minted = await installationToken(deps, config, 42, "acme/app", [
      "acme/r1",
      "acme/r2",
    ]);
    assert.equal(listingCalls(deps).length, 1);
    assert.deepEqual(deps.calls.at(-1)?.body, { repositories: ["app", "r1"] });
    assert.equal(minted.limited, undefined);
  });

  it("reads further pages until the total, and stops at an empty page", async () => {
    const deps = fakeDeps(
      routes([
        page(numbered(0, 100), 250),
        page(numbered(100, 100), 250),
        page(numbered(200, 50), 250),
      ]),
    );
    const minted = await installationToken(deps, config, 42, "acme/app", [
      "acme/r000",
      "acme/r150",
      "acme/r249",
    ]);
    assert.deepEqual(
      listingCalls(deps).map((c) => c.query),
      ["?per_page=100&page=1", "?per_page=100&page=2", "?per_page=100&page=3"],
    );
    assert.deepEqual(deps.calls.at(-1)?.body, {
      repositories: ["app", "r000", "r150", "r249"],
    });
    assert.equal(minted.limited, undefined);
    const shrunk = fakeDeps(routes([page(numbered(0, 100), 250), page([], 250)]));
    const cut = await installationToken(shrunk, config, 42, "acme/app", ["acme/r000"]);
    assert.equal(listingCalls(shrunk).length, 2);
    assert.deepEqual(cut.limited, { installed: 250, checked: 100, kept: 2 });
  });

  it("stops after the page bound and reports what it left unchecked", async () => {
    const full = (n: number) =>
      page(
        Array.from({ length: 100 }, (_, i) => `acme/p${n}-${i}`),
        700,
      );
    const deps = fakeDeps(routes([full(1), full(2), full(3), full(4), full(5), full(6)]));
    const minted = await installationToken(deps, config, 42, "acme/app", [
      "acme/p1-0",
      "acme/p6-0",
    ]);
    assert.equal(listingCalls(deps).length, maxListPages);
    assert.deepEqual(deps.calls.at(-1)?.body, { repositories: ["app", "p1-0"] });
    assert.deepEqual(minted.limited, { installed: 700, checked: 500, kept: 2 });
  });

  it("keeps the job's repository and the first 499 others by name", async () => {
    const all = numbered(0, 500);
    const pages = [0, 1, 2, 3, 4].map((n) => page(numbered(n * 100, 100), 500));
    const deps = fakeDeps(routes(pages));
    const reversed = [...all].reverse();
    const minted = await installationToken(deps, config, 42, "acme/app", reversed);
    const { repositories } = deps.calls.at(-1)?.body as { repositories: string[] };
    assert.equal(repositories.length, maxTokenRepos);
    assert.equal(repositories[0], "app");
    assert.equal(repositories[1], "r000");
    assert.equal(repositories.at(-1), "r498");
    assert.equal(minted.repos, 500);
    assert.deepEqual(minted.limited, { installed: 500, checked: 500, kept: 500 });
  });

  it("answers 409 for a repository without the App", async () => {
    for (const reply of [{ status: 404 }, { status: 200, body: {} }]) {
      const deps = fakeDeps({ [installation]: reply });
      await assert.rejects(installationToken(deps, config, 42, "acme/app", []), {
        status: 409,
        code: "APP_NOT_INSTALLED",
      });
      assert.equal(deps.calls.length, 1);
    }
  });

  it("answers 409 for a repository of another installation", async () => {
    const deps = fakeDeps({ [installation]: installed });
    for (const mintToken of [
      () => installationToken(deps, config, 43, "acme/app", []),
      () => stageToken(deps, config, 43, "acme/app"),
    ]) {
      await assert.rejects(mintToken(), { status: 409, code: "APP_NOT_INSTALLED" });
    }
  });

  it("names an App GitHub refuses, an outage and a missing token", async () => {
    await assert.rejects(
      installationToken(
        fakeDeps({ [installation]: { status: 401 } }),
        config,
        42,
        "acme/app",
        [],
      ),
      { status: 500, code: "APP_AUTH_REJECTED" },
    );
    const refused = fakeDeps({ [installation]: installed, [mint]: { status: 401 } });
    await assert.rejects(installationToken(refused, config, 42, "acme/app", []), {
      status: 500,
      code: "APP_AUTH_REJECTED",
    });
    const outages: Record<string, Reply | Reply[]>[] = [
      { [mint]: { status: 500 } },
      { [mint]: [wide, { status: 500 }], [listing]: page(["acme/app"]) },
    ];
    for (const outage of outages) {
      const deps = fakeDeps({ [installation]: installed, ...outage });
      await assert.rejects(installationToken(deps, config, 42, "acme/app", []), {
        status: 502,
        code: "GITHUB_UNAVAILABLE",
        message: "Minting the token failed (500)",
      });
    }
    const empty = fakeDeps({
      [installation]: installed,
      [mint]: { status: 201, body: { token: "x" } },
    });
    await assert.rejects(installationToken(empty, config, 42, "acme/app", []), {
      code: "GITHUB_UNAVAILABLE",
      message: "GitHub returned no token",
    });
    const slugless = fakeDeps({
      [installation]: { status: 200, body: { id: 42 } },
      [mint]: { status: 201, body: token },
    });
    await assert.rejects(installationToken(slugless, config, 42, "acme/app", []), {
      status: 502,
      code: "GITHUB_UNAVAILABLE",
      message: "GitHub returned no App slug",
    });
    assert.equal(slugless.calls.length, 1);
  });

  it("answers 502 with no token when the listing fails", async () => {
    for (const status of [401, 403, 500]) {
      const deps = fakeDeps(routes({ status }));
      await assert.rejects(installationToken(deps, config, 42, "acme/app", []), {
        status: 502,
        code: "GITHUB_UNAVAILABLE",
        message: `Listing the installation's repositories failed (${status})`,
      });
      assert.equal(listingCalls(deps).length, maxRetries + 1);
      assert.equal(deps.calls.filter((c) => c.url.endsWith("access_tokens")).length, 1);
    }
    const malformed = fakeDeps(routes({ status: 200, body: { total_count: 1 } }));
    await assert.rejects(installationToken(malformed, config, 42, "acme/app", []), {
      status: 502,
      message: "GitHub returned no repository list",
    });
  });

  it("stays within the subrequest budget with every retry", async () => {
    const retried = (reply: Reply): Reply[] => [
      { status: 500 },
      { status: 500 },
      { status: 500 },
      reply,
    ];
    const full = (n: number) =>
      page(
        Array.from({ length: 100 }, (_, i) => `acme/p${n}-${i}`),
        900,
      );
    const deps = fakeDeps({
      [installation]: retried(installed),
      [mint]: [...retried(wide), ...retried(final)],
      [listing]: [1, 2, 3, 4, 5].flatMap((n) => retried(full(n))),
    });
    await installationToken(deps, config, 42, "acme/app", []);
    // The bot read adds at most 4 more attempts: 36 of the 50 a request may make.
    assert.equal(deps.calls.length, (3 + maxListPages) * (maxRetries + 1));
    assert.ok(deps.calls.length + maxRetries + 1 <= 50);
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

describe("a call with its own accept and answer check", () => {
  it("sends the accept header and retries a 2xx body that is no answer", async () => {
    const deps = fakeDeps({
      "POST /graphql":
        [{ status: 200, body: { no: 1 } }, { status: 200, body: { ok: 1 } }],
    });
    const accepted: Array<string | null> = [];
    const answer = await call({
      ...deps,
      fetch: (input, init) => {
        accepted.push(new Headers(init?.headers).get("accept"));
        return deps.fetch(input, init);
      },
    }, {
      method: "POST",
      path: "/graphql",
      auth: "t",
      accept: "application/x-test",
      answered: (data) => (data as { ok?: number }).ok === 1,
    });
    assert.deepEqual(answer.data, { ok: 1 });
    assert.deepEqual(accepted, ["application/x-test", "application/x-test"]);
    assert.deepEqual(deps.waits, [1]);
  });

  it("fails with the status after the last body that is no answer", async () => {
    const deps = fakeDeps({ "POST /graphql": { status: 200, body: {} } });
    const request = { method: "POST", path: "/graphql", auth: "t" };
    await assert.rejects(call(deps, { ...request, answered: () => false }),
      { status: 200 });
    assert.deepEqual(deps.waits, [1, 4, 9]);
  });
});
