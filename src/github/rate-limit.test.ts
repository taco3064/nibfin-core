import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { primaryLimitText } from "./errors.ts";
import {
  failure,
  fakeGitHub,
  rateLimitAnswer,
  rateLimitRoute,
} from "./fake-github.test.ts";
import { rateLimitedInLog, readExhaustedLimit } from "./rate-limit.ts";

const reset = 1795874400;

describe("readExhaustedLimit", () => {
  it("returns the REST limit when it has no requests left", async () => {
    const github = fakeGitHub({ [rateLimitRoute]: rateLimitAnswer({ core: 0 }, reset) });
    const lines: string[] = [];
    const limit = await readExhaustedLimit(github.client, (line) => lines.push(line));
    assert.deepEqual(limit, { resource: "core", reset: new Date(reset * 1000) });
    assert.deepEqual(lines, []);
  });

  it("returns the GraphQL limit when only it is exhausted", async () => {
    const github = fakeGitHub({ [rateLimitRoute]: rateLimitAnswer({ graphql: 0 }) });
    const limit = await readExhaustedLimit(github.client, () => {});
    assert.equal(limit?.resource, "graphql");
  });

  it("returns nothing while requests are left or the answer lacks a reset", async () => {
    const github = fakeGitHub({ [rateLimitRoute]: rateLimitAnswer({ core: 1 }) });
    assert.equal(await readExhaustedLimit(github.client, () => {}), undefined);
    github.routes.set(rateLimitRoute, {
      data: { resources: { core: { remaining: 0, reset: "soon" } } },
    });
    assert.equal(await readExhaustedLimit(github.client, () => {}), undefined);
    github.routes.set(rateLimitRoute, { data: {} });
    assert.equal(await readExhaustedLimit(github.client, () => {}), undefined);
  });

  it("reads GitHub again instead of a kept answer", async () => {
    const github = fakeGitHub();
    assert.equal(await readExhaustedLimit(github.client, () => {}), undefined);
    github.routes.set(rateLimitRoute, rateLimitAnswer({ core: 0 }));
    assert.equal((await readExhaustedLimit(github.client, () => {}))?.resource, "core");
    assert.equal(github.calls.length, 2);
  });

  it("logs a failed read and takes the limit as not exhausted", async () => {
    const github = fakeGitHub({ [rateLimitRoute]: failure(500) });
    const lines: string[] = [];
    assert.equal(
      await readExhaustedLimit(github.client, (line) => lines.push(line)),
      undefined,
    );
    assert.equal(github.calls.length, 4);
    assert.deepEqual(lines, [
      "Could not read the rate limit (read the rate limit: read failed (HTTP 500)); " +
        "taken as not exhausted",
    ]);
  });
});

describe("rateLimitedInLog", () => {
  it("finds GitHub's and Core's primary rate-limit texts", () => {
    assert.ok(
      rateLimitedInLog(
        "2026-11-27T16:45:01Z ##[error]API rate limit exceeded for user ID 42.",
      ),
    );
    assert.ok(
      rateLimitedInLog(
        "nibfin: GITHUB_READ_FAILED: read acme/app: read failed (HTTP 403, " +
          `${primaryLimitText})`,
      ),
    );
  });

  it("ignores other failures and secondary limits", () => {
    assert.equal(rateLimitedInLog(""), false);
    assert.equal(rateLimitedInLog("Error: Process completed with exit code 1."), false);
    const secondary = "read failed (HTTP 403, rate limited (secondary))";
    assert.equal(rateLimitedInLog(secondary), false);
    assert.equal(rateLimitedInLog("api rate limit"), false);
  });
});
