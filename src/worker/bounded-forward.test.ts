import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { forwardBounded, noAnswerCode } from "./bounded-forward.ts";
import { failure, rememberQuota } from "./http.ts";
import { myInstallations } from "./my-installations.ts";
import { fakeDeps, request } from "./fake-worker.test.ts";

const noon = Date.UTC(2026, 11, 10, 12);
const never = { fetch: () => new Promise<Response>(() => undefined) };
const req = () => new Request("https://w.example/installations/42/hosts/self");
const quotaText = "Exceeded allowed rows read in Durable Objects free tier.";

let logMock: ReturnType<typeof mock.method>;
beforeEach(() => {
  rememberQuota(0, true);
  logMock = mock.method(console, "log", () => undefined);
});
afterEach(() => {
  logMock.mock.restore();
  mock.timers.reset();
});

/** Runs `forwardBounded` against a stub, moving the clock past the deadline. */
async function stalled(
  stub: { fetch(r: Request): Promise<Response> },
  now = () => noon,
) {
  mock.timers.enable({ apis: ["setTimeout"] });
  const pending = forwardBounded(stub, req(), 45_000, now);
  mock.timers.tick(45_000);
  return pending;
}

describe("forwardBounded", () => {
  it("answers INSTALLATION_NO_ANSWER when it stalls and no quota is known", async () => {
    const answer = await stalled(never);
    assert.equal(answer.status, 503);
    assert.equal(((await answer.json()) as { code: string }).code, noAnswerCode);
  });

  it("answers the quota when a quota answer was seen before", async () => {
    const seen = failure(new Error(quotaText), noon);
    const stub = { fetch: () => Promise.resolve(seen) };
    const first = await forwardBounded(stub, req(), 45_000, () => noon);
    assert.equal(first.status, 503);
    const answer = await stalled(never, () => noon + 1000);
    const body = await answer.json() as Record<string, string>;
    assert.deepEqual([answer.status, body.code, body.reset_at],
      [503, "CLOUDFLARE_QUOTA_EXCEEDED", "2026-12-11T00:00:00.000Z"]);
    assert.equal(answer.headers.get("retry-after"), String(12 * 3600 - 1));
  });

  it("no longer treats the quota as used up after reset_at", async () => {
    failure(new Error(quotaText), noon);
    const answer = await stalled(never, () => Date.UTC(2026, 11, 11, 0, 0, 1));
    assert.equal(((await answer.json()) as { code: string }).code, noAnswerCode);
  });

  it("passes an answer in time on unchanged and leaves no timer", async () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    const clear = mock.method(globalThis, "clearTimeout");
    const original = new Response("hello", { status: 201, headers: { "x-a": "b" } });
    const stub = { fetch: () => Promise.resolve(original) };
    const answer = await forwardBounded(stub, req());
    assert.equal(answer, original);
    assert.equal(await answer.text(), "hello");
    assert.equal(clear.mock.callCount(), 1);
    clear.mock.restore();
  });

  it("ignores a 503 that is not the quota, or not JSON", async () => {
    const bodies = ["no json", '{"code":"X"}', '{"code":"CLOUDFLARE_QUOTA_EXCEEDED"}'];
    for (const body of bodies) {
      const answer = await forwardBounded(
        { fetch: () => Promise.resolve(new Response(body, { status: 503 })) }, req());
      assert.equal(await answer.text(), body);
    }
    const answer = await stalled(never);
    assert.equal(((await answer.json()) as { code: string }).code, noAnswerCode);
  });

  it("leaves a thrown quota error to failure()", async () => {
    const stub = { fetch: () => Promise.reject(new Error(quotaText)) };
    await assert.rejects(forwardBounded(stub, req()), (error) => {
      assert.equal(failure(error, noon).status, 503);
      return true;
    });
  });

  it("uses the real clock and deadline by default", async () => {
    const answer = await forwardBounded(
      { fetch: () => Promise.resolve(new Response("ok")) }, req());
    assert.equal(await answer.text(), "ok");
  });
});

describe("GET /installations with a stalled object", () => {
  it("is answered with the no-answer code", async () => {
    const account = { id: 100, login: "acme", type: "User" };
    const deps = fakeDeps({
      "GET /user": { status: 200, body: { id: 100, login: "ann" } },
      "GET /user/installations": {
        status: 200,
        body: { total_count: 1, installations: [{ id: 42, account }] },
      },
    });
    mock.timers.enable({ apis: ["setTimeout"] });
    const pending = myInstallations(deps, request("/installations", { token: "ghu_x" }),
      (_id, mine) => forwardBounded(never, mine, 10));
    for (let i = 0; i < 20; i++) {
      await Promise.resolve();
    }
    mock.timers.tick(10);
    const answer = await pending;
    assert.equal(answer.status, 503);
    assert.equal(((await answer.json()) as { code: string }).code, noAnswerCode);
  });
});
