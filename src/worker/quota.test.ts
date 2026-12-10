// A used up Cloudflare quota is answered as itself, with when it recovers, wherever the
// refused call was made (Proposal R2.15). The error is simulated with the reported text.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import {
  call,
  checkIn,
  connect,
  registerRepo,
} from "./drive-worker.test.ts";
import { appConfig, fakeDeps, fakeWorker, request } from "./fake-worker.test.ts";
import { failure, isQuotaError } from "./http.ts";
import { myInstallations } from "./my-installations.ts";
import { runRound } from "./offline-limit.ts";
import { installationState } from "./removal.ts";
import { Service } from "./service.ts";

let logs: string[] = [];
let logMock: ReturnType<typeof mock.method>;
beforeEach(() => {
  logs = [];
  logMock = mock.method(console, "log", (line: string) => {
    logs.push(line);
  });
});
afterEach(() => logMock.mock.restore());

const text = "Exceeded allowed rows read in Durable Objects free tier.";
const refused = () => new Error(text);
const noon = Date.UTC(2026, 11, 10, 12);

const worker = () => fakeWorker({
  routes: { "GET /user": { status: 200, body: { id: 100, login: "ann" } } },
});

describe("a used up Cloudflare quota", () => {
  it("is recognized by Cloudflare's text only", () => {
    assert.ok(isQuotaError(refused()));
    for (const other of [new Error("Exceeded allowed memory"), new Error("x"), text]) {
      assert.equal(isQuotaError(other), false);
    }
  });

  it("is answered with the quota and the next 00:00 UTC", async () => {
    const answer = failure(refused(), noon);
    assert.equal(answer.status, 503);
    assert.equal(answer.headers.get("retry-after"), String(12 * 60 * 60));
    const body = await answer.json() as Record<string, string>;
    assert.deepEqual([body.code, body.quota, body.reset_at], [
      "CLOUDFLARE_QUOTA_EXCEEDED", "durable_objects", "2026-12-11T00:00:00.000Z",
    ]);
    assert.ok(body.message.includes(body.reset_at));
    assert.ok(!JSON.stringify([body, logs]).includes("rows read"));
  });

  it("reaches a host whose request storage refuses", async () => {
    const w = worker();
    await registerRepo(w);
    const key = await checkIn(w);
    w.state.storage.get = () => Promise.reject(refused());
    w.state.storage.list = () => Promise.reject(refused());
    // An instance that has read nothing yet, so that the request reads storage.
    const service = new Service(
      installationState(w.state), appConfig, w.deps, w.sockets);
    const answer = await call({ ...w, service }, "/status", { token: key });
    assert.deepEqual([answer.status, answer.body.code],
      [503, "CLOUDFLARE_QUOTA_EXCEEDED"]);
  });

  it("is passed on by /installations", async () => {
    const account = { id: 100, login: "acme", type: "User" };
    const deps = fakeDeps({
      "GET /user": { status: 200, body: { id: 100, login: "ann" } },
      "GET /user/installations": {
        status: 200,
        body: { total_count: 1, installations: [{ id: 42, account }] },
      },
    });
    const answer = await myInstallations(deps,
      request("/installations", { token: "ghu_x" }),
      () => Promise.resolve(failure(refused(), noon)));
    assert.equal(answer.status, 503);
    const { code } = await answer.json() as { code: string };
    assert.equal(code, "CLOUDFLARE_QUOTA_EXCEEDED");
  });

  it("is named in the log of a background round", async () => {
    const w = worker();
    await registerRepo(w);
    await connect(w, await checkIn(w));
    await runRound({
      storage: w.storage,
      config: appConfig,
      deps: w.deps,
      connected: () => Promise.reject(refused()),
      jobs: () => Promise.resolve([]),
    });
    assert.ok(logs.some((line) => line.includes("OFFLINE_LIMIT_ROUND_FAILED") &&
      line.includes("CLOUDFLARE_QUOTA_EXCEEDED")));
  });
});
