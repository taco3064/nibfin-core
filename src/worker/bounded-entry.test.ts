// The three routes that left `gh nibfin` without an answer when the Durable Objects
// quota was used up, driven through the Worker's entry with an object that never
// answers (Proposal R2.15).
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import "./fake-cloudflare.test.ts";
import { userToken } from "./drive-worker.test.ts";
import { appKey, ownerId, request } from "./fake-worker.test.ts";
import { failure, rememberQuota } from "./http.ts";

const { default: entry } = await import("./index.ts");

const env = {
  NIBFIN_APP_CLIENT_ID: "Iv1.client",
  NIBFIN_APP_PRIVATE_KEY: appKey,
  NIBFIN_WEBHOOK_SECRET: "WEBHOOK-SECRET-VALUE",
  QUEUE: {
    idFromName: (name: string) => name,
    get: () => ({ fetch: () => new Promise<Response>(() => undefined) }),
  },
};

const routes: [string, string, Parameters<typeof request>[1]][] = [
  ["init plan", "/installations/42/repos/acme/app/init/plan",
    { method: "POST", token: userToken, json: {} }],
  ["host revocation", "/installations/42/hosts/self",
    { method: "DELETE", token: userToken }],
  ["installation list", "/installations", { token: userToken }],
];

let logMock: ReturnType<typeof mock.method>;
let githubMock: ReturnType<typeof mock.method>;
beforeEach(() => {
  rememberQuota(0, true);
  logMock = mock.method(console, "log", () => undefined);
  githubMock = mock.method(globalThis, "fetch", (input: string) => {
    const { pathname } = new URL(input);
    return Promise.resolve(Response.json(pathname === "/user"
      ? { id: ownerId, login: "ann" }
      : { installations: [{ id: 42, account: { login: "acme", type: "User" } }] }));
  });
});
afterEach(() => {
  githubMock.mock.restore();
  logMock.mock.restore();
  mock.timers.reset();
});

/** Sends through the entry and moves the mocked clock past the deadline. */
async function stalled(init: Parameters<typeof request>[1], path: string) {
  mock.timers.enable({ apis: ["setTimeout"] });
  const pending = entry.fetch(request(path, init), env);
  for (let i = 0; i < 50; i++) {
    await Promise.resolve();
  }
  mock.timers.tick(45_000);
  return pending;
}

describe("a stalled installation object, through the entry", () => {
  for (const [name, path, init] of routes) {
    it(`answers ${name} with the no-answer code`, async () => {
      const answer = await stalled(init, path);
      assert.equal(answer.status, 503);
      assert.equal(((await answer.json()) as { code: string }).code,
        "INSTALLATION_NO_ANSWER");
    });

    it(`answers ${name} with the quota once a quota answer was seen`, async () => {
      failure(new Error("Exceeded allowed rows read in Durable Objects free tier."),
        Date.now());
      const answer = await stalled(init, path);
      const body = await answer.json() as Record<string, string>;
      assert.equal(answer.status, 503);
      assert.equal(body.code, "CLOUDFLARE_QUOTA_EXCEEDED");
      assert.ok(body.reset_at);
      assert.ok(Number(answer.headers.get("retry-after")) > 0);
    });
  }
});
