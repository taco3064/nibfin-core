import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import {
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
const owner: Reply = { status: 200, body: { id: ownerId, login: "ann" } };

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const pem = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
/** A line from the middle of the App key, to look for wherever the key must not be. */
const keyLine = pem.split("\n")[5];

function worker(routes: Record<string, Reply | Reply[]> = {}, organization = false) {
  const config = { ...(organization ? orgConfig : userConfig), privateKey: pem };
  return fakeWorker({ routes: { "GET /user": owner, ...routes }, config });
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

async function checkIn(w: Worker, name = "laptop"): Promise<string> {
  const answer = await call(w, "/hosts", {
    method: "POST",
    token: ghToken,
    json: { name },
  });
  assert.equal(answer.status, 201, JSON.stringify(answer.body));
  return answer.body.key as string;
}

describe("worker App maintenance", () => {
  const workerUrl = "https://worker.example/webhook";
  const workerSecret = "WEBHOOK-SECRET-VALUE";
  const appSecret = "APP-SECRET-SET-BY-HAND";
  const hookPath = "/app/hook/config";
  const app: Reply = { status: 200, body: { slug: "nibfin-acme", id: 4242 } };
  const hookReply = (url: string | null, secret: unknown): Reply =>
    ({ status: 200, body: { content_type: "json", insecure_ssl: "0", url, secret } });
  const membership = "GET /user/memberships/orgs/acme";
  const role = (state: string, value: string): Reply =>
    ({ status: 200, body: { state, role: value } });
  const userInstallation = "GET /users/ann/installation";
  const orgInstallation = "GET /orgs/acme/installation";
  const permissions = { issues: "write", contents: "read", administration: "admin" };
  const events = ["issues", "issue_comment", "pull_request"];
  const installed = (selection: unknown, extra: Record<string, unknown> = {}): Reply => ({
    status: 200,
    body: { id: 42, repository_selection: selection, permissions, events, ...extra },
  });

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
    assert.ok(!w.deps.calls.some((item) => item.url.endsWith("/installation")));
  });

  it("serves only an active admin of an organization Worker", async () => {
    const routes = {
      "GET /app": app,
      [`GET ${hookPath}`]: hookReply(workerUrl, "x"),
      [orgInstallation]: installed("all"),
    };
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
      assert.ok(!w.deps.calls.some((item) => item.url.endsWith("/installation")));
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
        [userInstallation]: installed("all"),
      });
      const answer = await call(w, "/app/status", { token: ghToken });
      assert.equal(answer.status, 200);
      assert.deepEqual(answer.body, {
        key: "usable",
        worker_url: workerUrl,
        app: { slug: "nibfin-acme", id: 4242 },
        hook: {
          url: "https://elsewhere.example/hook",
          url_matches: false,
          secret: expected,
        },
        installed: true,
        repository_selection: "all",
        permissions,
        events,
      });
      assert.equal(answer.response.headers.get("cache-control"), "no-store");
    }
    const matching = worker({
      "GET /app": app,
      [`GET ${hookPath}`]: hookReply(workerUrl, workerSecret),
      [userInstallation]: installed("all"),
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

  it("answers 502 and no partial App when GitHub omits the App's slug", async () => {
    const w = worker({ "GET /app": { status: 200, body: { id: 4242 } } });
    const answer = await call(w, "/app/status", { token: ghToken });
    assert.equal(answer.status, 502);
    assert.deepEqual(Object.keys(answer.body).sort(), ["code", "message"]);
    assert.equal(answer.body.code, "GITHUB_UNAVAILABLE");
    assert.equal(w.deps.calls.filter((item) => item.url.startsWith("/app")).length, 1);
  });

  it("reports whether the App is installed on the owner's account", async () => {
    const hook = {
      "GET /app": app,
      [`GET ${hookPath}`]: hookReply(workerUrl, workerSecret),
    };
    for (const selection of ["all", "selected"]) {
      const w = worker({ ...hook, [userInstallation]: installed(selection) });
      const answer = await call(w, "/app/status", { token: ghToken });
      assert.equal(answer.status, 200);
      assert.equal(answer.body.installed, true);
      assert.equal(answer.body.repository_selection, selection);
      assert.deepEqual(answer.body.permissions, permissions);
      assert.deepEqual(answer.body.events, events);
      const read = w.deps.calls.find((item) => item.url === "/users/ann/installation");
      assert.match(read?.auth ?? "", /^Bearer [\w-]+\.[\w-]+\.[\w-]+$/);
    }
    const w = worker({ ...hook, [userInstallation]: { status: 404 } });
    const answer = await call(w, "/app/status", { token: ghToken });
    assert.equal(answer.status, 200);
    assert.equal(answer.body.installed, false);
    assert.ok(!("repository_selection" in answer.body));
    assert.ok(!("permissions" in answer.body));
    assert.ok(!("events" in answer.body));
    assert.equal(
      w.deps.calls.filter((item) => item.url === "/users/ann/installation").length,
      1,
      "a 404 is an answer, not retried",
    );
  });

  it("reads an organization Worker's installation, not the admin's", async () => {
    const w = worker({
      "GET /app": app,
      [`GET ${hookPath}`]: hookReply(workerUrl, workerSecret),
      [membership]: role("active", "admin"),
      [orgInstallation]: { status: 404 },
      [userInstallation]: installed("all"),
    }, true);
    const answer = await call(w, "/app/status", { token: ghToken });
    assert.equal(answer.status, 200);
    assert.equal(answer.body.installed, false);
    assert.ok(w.deps.calls.some((item) => item.url === "/orgs/acme/installation"));
    assert.ok(!w.deps.calls.some((item) => item.url.startsWith("/users/")));
  });

  it("answers an installation read that fails like the other App reads", async () => {
    const hook = {
      "GET /app": app,
      [`GET ${hookPath}`]: hookReply(workerUrl, workerSecret),
    };
    for (const [reply, status, code] of [
      [{ status: 503 }, 502, "GITHUB_UNAVAILABLE"],
      [{ status: 401 }, 500, "APP_AUTH_REJECTED"],
      [installed(null), 502, "GITHUB_UNAVAILABLE"],
      [{ status: 200, body: { repository_selection: "all" } }, 502, "GITHUB_UNAVAILABLE"],
      [{ status: 200, body: [] }, 502, "GITHUB_UNAVAILABLE"],
      [installed("all", { permissions: undefined }), 502, "GITHUB_UNAVAILABLE"],
      [installed("all", { permissions: null }), 502, "GITHUB_UNAVAILABLE"],
      [installed("all", { permissions: ["issues"] }), 502, "GITHUB_UNAVAILABLE"],
      [installed("all", { permissions: { issues: 2 } }), 502, "GITHUB_UNAVAILABLE"],
      [installed("all", { events: undefined }), 502, "GITHUB_UNAVAILABLE"],
      [installed("all", { events: "issues" }), 502, "GITHUB_UNAVAILABLE"],
      [installed("all", { events: ["issues", 3] }), 502, "GITHUB_UNAVAILABLE"],
    ] as Array<[Reply, number, string]>) {
      const w = worker({ ...hook, [userInstallation]: reply });
      const answer = await call(w, "/app/status", { token: ghToken });
      assert.equal(answer.status, status);
      assert.equal(answer.body.code, code);
    }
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
      [{
        "GET /app": app,
        [`GET ${hookPath}`]: hookReply(workerUrl, appSecret),
        [userInstallation]: installed("selected"),
      }, "GET", "/app/status"],
      [{
        "GET /app": app,
        [`GET ${hookPath}`]: hookReply(workerUrl, workerSecret),
        [userInstallation]: { status: 404 },
      }, "GET", "/app/status"],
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
          .filter((item) =>
            item.url.startsWith("/app") || item.url.endsWith("/installation"))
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
