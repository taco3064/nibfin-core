import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { describe, it, mock } from "node:test";
import { keyOptional, readConfig, type WorkerEnv } from "./config.ts";
import { hostName } from "./hosts.ts";
import { bearer, failure, json, readBody, WorkerError } from "./http.ts";
import { repoName } from "./registry.ts";
import { compareSecret, verifySignature } from "./signature.ts";

const env = (overrides: Partial<WorkerEnv> = {}): WorkerEnv => ({
  QUEUE: {
    idFromName: () => "id",
    get: () => ({ fetch: () => Promise.resolve(new Response()) }),
  },
  NIBFIN_OWNER: "ann",
  NIBFIN_OWNER_ID: "100",
  NIBFIN_OWNER_TYPE: "User",
  NIBFIN_APP_CLIENT_ID: "Iv1.client",
  NIBFIN_APP_PRIVATE_KEY: "KEY",
  NIBFIN_WEBHOOK_SECRET: "SECRET",
  ...overrides,
});

function rejectsWith(run: () => unknown, status: number, code: string, message?: string) {
  assert.throws(run, (error: unknown) => {
    assert.ok(error instanceof WorkerError);
    assert.equal(error.status, status);
    assert.equal(error.code, code);
    if (message !== undefined) {
      assert.equal(error.message, message);
    }
    return true;
  });
}

describe("worker config", () => {
  it("reads a user and an organization Worker", () => {
    assert.deepEqual(readConfig(env()), {
      owner: "ann",
      ownerId: 100,
      organization: false,
      clientId: "Iv1.client",
      privateKey: "KEY",
      webhookSecret: "SECRET",
      liveDetails: false,
    });
    const org = readConfig(env({ NIBFIN_OWNER_TYPE: "Organization" }));
    assert.equal(org.organization, true);
  });

  it("turns the live details on only for exactly on, and never fails over them", () => {
    for (const set of ["on", " on\n"]) {
      assert.equal(readConfig(env({ NIBFIN_LIVE_DETAILS: set })).liveDetails, true);
    }
    for (const set of [undefined, "", " ", "ON", "true", "1", "off", "on please"]) {
      assert.equal(readConfig(env({ NIBFIN_LIVE_DETAILS: set })).liveDetails, false);
    }
  });

  it("names a missing or invalid variable but never its value", () => {
    rejectsWith(
      () => readConfig(env({ NIBFIN_WEBHOOK_SECRET: undefined })),
      500,
      "WORKER_CONFIG_MISSING",
      "NIBFIN_WEBHOOK_SECRET is not set",
    );
    rejectsWith(
      () => readConfig(env({ NIBFIN_APP_PRIVATE_KEY: " " })),
      500,
      "WORKER_CONFIG_MISSING",
    );
    rejectsWith(
      () => readConfig(env({ NIBFIN_OWNER_ID: "x1" })),
      500,
      "WORKER_CONFIG_INVALID",
      "NIBFIN_OWNER_ID is not valid",
    );
    rejectsWith(
      () => readConfig(env({ NIBFIN_OWNER_TYPE: "Bot" })),
      500,
      "WORKER_CONFIG_INVALID",
      "NIBFIN_OWNER_TYPE is not valid",
    );
  });

  it("tolerates a missing App key only when asked, for the App paths", () => {
    for (const key of [undefined, " "]) {
      const config = readConfig(env({ NIBFIN_APP_PRIVATE_KEY: key }), true);
      assert.equal(config.privateKey, "");
    }
    assert.equal(readConfig(env(), true).privateKey, "KEY");
    rejectsWith(
      () => readConfig(env({ NIBFIN_APP_PRIVATE_KEY: "", NIBFIN_OWNER: "" }), true),
      500,
      "WORKER_CONFIG_MISSING",
      "NIBFIN_OWNER is not set",
    );
    assert.equal(keyOptional("/app/status"), true);
    assert.equal(keyOptional("/app/sync"), true);
    for (const path of ["/app", "/webhook", "/live", "/hosts", "/repos"]) {
      assert.equal(keyOptional(path), false, path);
    }
  });
});

describe("worker http", () => {
  it("answers JSON that no cache keeps", async () => {
    const response = json(201, { a: 1 });
    assert.equal(response.status, 201);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.deepEqual(await response.json(), { a: 1 });
  });

  it("answers a failure with its code, anything else without its message", async () => {
    const logs = mock.method(console, "log", () => undefined);
    try {
      const known = failure(new WorkerError(403, "NOT_OWNER", "no"));
      assert.equal(known.status, 403);
      assert.deepEqual(await known.json(), { code: "NOT_OWNER", message: "no" });
      const other = failure(new Error("secret detail"));
      assert.equal(other.status, 500);
      assert.deepEqual(await other.json(), {
        code: "WORKER_FAILED",
        message: "The Worker failed",
      });
      failure("text");
      const lines = logs.mock.calls.map((call) => String(call.arguments[0]));
      assert.deepEqual(lines, [
        '{"code":"NOT_OWNER","status":403}',
        '{"code":"WORKER_FAILED","error":"Error"}',
        '{"code":"WORKER_FAILED","error":"string"}',
      ]);
    } finally {
      logs.mock.restore();
    }
  });

  it("reads a bearer token", () => {
    const with_ = new Request("https://w.example", {
      headers: { authorization: "Bearer abc" },
    });
    assert.equal(bearer(with_), "abc");
    assert.equal(bearer(new Request("https://w.example")), undefined);
  });

  it("reads only a small JSON object body", async () => {
    const body = (text: string) =>
      readBody(new Request("https://w.example", { method: "POST", body: text }));
    assert.deepEqual(await body(""), {});
    assert.deepEqual(await body('{"a":1}'), { a: 1 });
    for (const text of ["[]", "null", "{", "1", `{"a":"${"x".repeat(17000)}"}`]) {
      await assert.rejects(body(text), { code: "BODY_INVALID", status: 400 });
    }
  });
});

describe("worker names", () => {
  it("checks host names", () => {
    assert.equal(hostName("laptop-1.home"), "laptop-1.home");
    for (const value of ["", "-x", "a b", "x".repeat(65), 3]) {
      rejectsWith(() => hostName(value), 400, "HOST_NAME_INVALID");
    }
  });

  it("checks repository names", () => {
    assert.equal(repoName("acme", "app.js"), "acme/app.js");
    for (const [owner, name] of [["-a", "b"], ["a", ".."], ["a", "b/c"], ["a", ""]]) {
      rejectsWith(() => repoName(owner, name), 400, "REPO_INVALID");
    }
  });
});

describe("webhook signature", () => {
  const body = new TextEncoder().encode('{"a":1}').buffer;
  const sign = (secret: string) =>
    `sha256=${createHmac("sha256", secret).update('{"a":1}').digest("hex")}`;

  it("accepts the HMAC of the raw body with the secret", async () => {
    assert.equal(await verifySignature("s", body, sign("s")), true);
  });

  it("refuses another secret, a malformed or a missing header", async () => {
    assert.equal(await verifySignature("s", body, sign("t")), false);
    assert.equal(await verifySignature("s", body, sign("s").toUpperCase()), false);
    assert.equal(await verifySignature("s", body, "sha1=00"), false);
    assert.equal(await verifySignature("s", body, null), false);
  });
});

describe("webhook secret comparison", () => {
  it("compares in constant time and answers only the outcome", async () => {
    assert.equal(await compareSecret("s3cret", "s3cret"), "match");
    assert.equal(await compareSecret("s3cret", "s3creT"), "mismatch");
    assert.equal(await compareSecret("s3cret", "s3cret-longer"), "mismatch");
    assert.equal(await compareSecret("s3cret", "s"), "mismatch");
  });

  it("says when GitHub returns no secret or a masked one", async () => {
    for (const value of [null, undefined, "", 5]) {
      assert.equal(await compareSecret("s3cret", value), "absent");
    }
    assert.equal(await compareSecret("s3cret", "********"), "hidden");
  });
});
