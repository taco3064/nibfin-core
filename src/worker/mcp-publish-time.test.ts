// The time limit of `publish_plan` and `publish_apply`, against a clock the tests move:
// GitHub that is slow, fails repeatedly or never answers ends in `partial` or
// `unconfirmed`, and the next call completes the plan without duplicates.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import "./fake-cloudflare.test.ts";
import { call, harness, rpc, signedIn, tokenPath } from "./fake-mcp.test.ts";
import { FakePublishGitHub, token, toolContext } from "./fake-publish.test.ts";
import { requiredSections } from "../github/publish-steps.ts";
import type { PlannedIssue } from "./publish-manifest.ts";

const { publishApply, publishPlan } = await import("./mcp-publish.ts");
const { limitsFrom, timed } = await import("./publish-time.ts");

let logMock: ReturnType<typeof mock.method>;
beforeEach(() => {
  logMock = mock.method(console, "log", () => {});
  mock.timers.enable({ apis: ["setTimeout"] });
});
afterEach(() => {
  logMock.mock.restore();
  mock.timers.reset();
});

const headings = requiredSections.map((name) => `## ${name}\n\ntext`).join("\n\n");
const planned = (key: string, manual?: true): PlannedIssue => ({
  key,
  repository: "acme/app",
  title: `Do ${key}`,
  body: manual
    ? "## What to do\n\nx\n\n## Why a person\n\nx\n\n## When done\n\nx"
    : `${headings}\n\nProposal rules: none`,
  assignees: ["ann"],
  ...(manual === undefined ? {} : { manual }),
});
const manifestOf = (issues: PlannedIssue[], edges: object[] = []) =>
  ({ plan: "p-1", conclusion: "PLAN_READY: all covered", issues, edges });
const one = manifestOf([planned("a")]);
const manual = manifestOf([planned("a", true)]);
const two = manifestOf([planned("a"), planned("b")],
  [{ blocked: "b", blocked_by: "a" }]);

interface Answer {
  state: string;
  message?: string;
  hash?: string;
  reasons?: unknown[];
  checked?: string[];
  left?: string[];
  issues?: Array<{ key: string }>;
  operation?: string;
}

const planSlow = "GitHub was slow, so the checks did not finish in time. Nothing was " +
  "written; call publish_plan again with the same manifest.";
const applySlow = "GitHub was slow, so this call stopped before finishing. Call " +
  "publish_apply again with the same manifest and hash; it finds what already exists.";

const start = 1_000_000;

type React = (
  forward: () => Promise<Response>,
  signal: AbortSignal,
) => Promise<Response>;

/** A call's context on a clock of its own, where `on` changes what a request does. */
function world(github = new FakePublishGitHub()) {
  const context = toolContext(github);
  const clock = { at: start };
  const waits: number[] = [];
  const on: Record<string, React> = {};
  const signals: AbortSignal[] = [];
  let each = 0;
  context.deps.now = () => clock.at;
  context.deps.wait = (seconds) => {
    waits.push(seconds);
    clock.at += seconds * 1000;
    return Promise.resolve();
  };
  context.deps.fetch = (input, init) => {
    clock.at += each;
    const path = decodeURIComponent(new URL(input as string).pathname);
    const react = on[`${init?.method ?? "GET"} ${path}`];
    const forward = () => github.fetch(input, init);
    return react === undefined ? forward() : react(forward, init!.signal!);
  };
  /** Moves the clock to `at` ms after the start, where the pending timer must end. */
  const expire = (at: number, signal?: AbortSignal) => {
    if (signal !== undefined) {
      signals.push(signal);
    }
    setImmediate(() => {
      const ms = start + at - clock.at;
      clock.at = start + at;
      mock.timers.tick(ms);
    });
    return new Promise<never>(() => {});
  };
  const slow = (ms: number) => {
    each = ms;
  };
  return { github, context, clock, waits, on, signals, expire, slow };
}

type World = ReturnType<typeof world>;

const plan = async (w: World, manifest: object) =>
  await publishPlan(w.context, token, { manifest }) as Answer;

/** The hash of `manifest`, from a preview against another GitHub. */
const hashOf = async (manifest: object) =>
  (await plan(world(), manifest)).hash!;

const apply = async (w: World, manifest: object) => await publishApply(
  w.context, token, { manifest, hash: await hashOf(manifest) }) as Answer;

/** The next call, unhurried, publishes the plan with one Issue for each key. */
async function completes(github: FakePublishGitHub, manifest: typeof two) {
  assert.equal((await apply(world(github), manifest)).state, "published");
  assert.deepEqual(github.issues.map((issue) => issue.title).sort(),
    manifest.issues.map((entry) => entry.title).sort());
}

/** A `publish_plan` answer that says GitHub was slow and that nothing was written. */
function slowPlan(w: World, answer: Answer) {
  assert.equal(answer.state, "partial");
  assert.equal(answer.message, planSlow);
  assert.equal(answer.hash, undefined);
  assert.deepEqual(answer.reasons, []);
  assert.deepEqual(w.github.writes(), []);
}

describe("publish_plan out of time", () => {
  it("starts no read after 35 s", async () => {
    const w = world();
    w.slow(10_000);
    slowPlan(w, await plan(w, two));
    assert.equal(w.github.calls.length, 4);
  });

  it("starts no retry wait that would not fit", async () => {
    const w = world();
    w.context.started = start - 25_000;
    w.github.fail["GET /search/issues"] = { status: 500 };
    slowPlan(w, await plan(w, two));
    assert.deepEqual(w.waits, [1, 4]);
  });

  it("answers at once when the time was used before the tool ran again", async () => {
    const w = world();
    w.context.started = start - 35_000;
    slowPlan(w, await plan(w, two));
    assert.deepEqual(w.github.calls, []);
  });

  it("ends a read that hangs, of the user or of the repository", async () => {
    for (const key of ["GET /user", "GET /repos/acme/app/issues"]) {
      const w = world();
      w.on[key] = (_, signal) => w.expire(35_000, signal);
      slowPlan(w, await plan(w, one));
      assert.equal(w.signals[0].aborted, true, key);
    }
  });

  it("ends a body that hangs", async () => {
    const w = world();
    w.on["GET /user"] = () => {
      void w.expire(35_000);
      return Promise.resolve(new Response(new ReadableStream()));
    };
    slowPlan(w, await plan(w, one));
  });

  it("leaves a body that fails to the reader of the response", async () => {
    const w = world();
    w.on["GET /user"] = () => Promise.resolve(new Response(new ReadableStream({
      start: (controller) => controller.error(new Error("cut")),
    })));
    await assert.rejects(plan(w, one), { code: "GITHUB_UNAVAILABLE" });
  });

  it("ends a call to the installation's object that hangs", async () => {
    const w = world();
    w.context.env = {
      QUEUE: {
        idFromName: (name: string) => name,
        get: () => ({ fetch: () => w.expire(35_000) }),
      },
    };
    const answer = await plan(w, one);
    slowPlan(w, answer);
    assert.deepEqual(answer.checked, ["plan id"]);
  });

  it("answers an unhurried call as before and leaves no timer", async () => {
    const w = world();
    const set = mock.method(globalThis, "setTimeout");
    const clear = mock.method(globalThis, "clearTimeout");
    const answer = await plan(w, two);
    assert.equal(answer.state, "ready");
    assert.ok(set.mock.callCount() > 0);
    assert.equal(clear.mock.callCount(), set.mock.callCount());
    set.mock.restore();
    clear.mock.restore();
  });
});

describe("publish_apply out of time", () => {
  it("answers what exists and what is left, and starts no step", async () => {
    const w = world();
    w.on["POST /repos/acme/app/issues"] = (forward) => {
      w.clock.at += 18_000;
      return forward();
    };
    const answer = await apply(w, two);
    assert.equal(answer.state, "partial");
    assert.equal(answer.message, applySlow);
    assert.deepEqual(answer.issues!.map((issue) => issue.key), ["a", "b"]);
    assert.deepEqual(answer.left,
      ["add Blocked by a to b", "add scope to a", "add scope to b"]);
    assert.equal(w.github.writes().length, 2);
    await completes(w.github, two);
  });

  it("answers every step left when reading the user takes too long", async () => {
    const w = world();
    w.on["GET /user"] = () => w.expire(35_000);
    const answer = await apply(w, two);
    assert.equal(answer.message, applySlow);
    assert.deepEqual(answer.issues, []);
    assert.equal(answer.left!.length, 5);
  });

  it("leaves a write that hangs without effect for the next call", async () => {
    for (const [key, step] of [
      ["POST /repos/acme/app/issues", "create a in acme/app"],
      ["POST /repos/acme/app/issues/2/dependencies/blocked_by",
        "add Blocked by a to b"],
      ["POST /repos/acme/app/issues/1/labels", "add scope to a"],
    ]) {
      const w = world();
      w.on[key] = (_, signal) => w.expire(40_000, signal);
      const answer = await apply(w, two);
      assert.equal(answer.state, "partial", key);
      assert.equal(answer.message, applySlow, key);
      assert.equal(answer.left![0], step);
      assert.equal(w.signals[0].aborted, true, key);
      await completes(w.github, two);
    }
  });

  it("counts a write that hangs after it took effect", async () => {
    for (const [key, manifest, left] of [
      ["POST /repos/acme/app/issues", manual, undefined],
      ["POST /repos/acme/app/issues", one, ["add scope to a"]],
      ["POST /repos/acme/app/issues/1/labels", one, undefined],
      ["POST /repos/acme/app/issues/2/dependencies/blocked_by", two,
        ["add scope to a", "add scope to b"]],
    ] as const) {
      const w = world();
      w.on[key] = async (forward) => {
        await forward();
        return w.expire(40_000);
      };
      const answer = await apply(w, manifest);
      assert.equal(answer.state, left === undefined ? "published" : "partial", key);
      assert.deepEqual(answer.left, left, key);
      assert.equal(w.github.writes().filter((made) => made === key).length, 1, key);
      await completes(w.github, manifest);
    }
  });

  it("sends no write again after 35 s", async () => {
    const w = world();
    const key = "POST /repos/acme/app/issues";
    w.on[key] = (forward) => {
      w.clock.at = start + 34_000;
      return forward();
    };
    w.github.fail[key] = { status: 500 };
    const answer = await apply(w, one);
    assert.equal(answer.message, applySlow);
    assert.equal(w.github.writes().length, 1);
    assert.deepEqual(w.waits, []);
  });

  it("answers unconfirmed when a read-back does not finish", async () => {
    for (const [key, operation] of [
      ["GET /repos/acme/app/issues/1", "create a in acme/app"],
      ["GET /repos/acme/app/issues/1/dependencies/blocking",
        "add Blocked by a to b"],
    ]) {
      const w = world();
      w.on[key] = (forward) => w.github.writes().length === 0
        ? forward()
        : w.expire(50_000);
      const answer = await apply(w, two);
      assert.equal(answer.state, "unconfirmed", key);
      assert.equal(answer.operation, operation);
      await completes(w.github, two);
    }
  });

  it("answers unconfirmed when it cannot tell whether a write was made", async () => {
    const w = world();
    w.on["POST /repos/acme/app/issues"] = () => {
      w.on["GET /search/issues"] = () => w.expire(50_000);
      return w.expire(40_000);
    };
    const answer = await apply(w, one);
    assert.equal(answer.state, "unconfirmed");
    assert.equal(answer.operation, "create a in acme/app");
    await completes(w.github, one);
  });

  it("bounds the read back of edges an earlier call added", async () => {
    const w = world();
    const first = world(w.github);
    first.on["GET /repos/acme/app/issues/1/dependencies/blocking"] =
      () => first.expire(50_000);
    assert.equal((await apply(first, two)).state, "unconfirmed");
    w.on["GET /repos/acme/app/issues/1/dependencies/blocking"] =
      () => w.expire(50_000);
    const answer = await apply(w, two);
    assert.equal(answer.state, "unconfirmed");
    assert.equal(answer.operation, "read back Blocked by of b");
    await completes(w.github, two);
  });
});

describe("the time limit", () => {
  it("keeps a signal the caller passed", async () => {
    const own = new AbortController();
    let seen: AbortSignal | undefined;
    const deps = timed({
      fetch: (_, init) => {
        seen = init!.signal!;
        return Promise.resolve(new Response(null, { status: 204 }));
      },
      wait: () => Promise.resolve(),
      now: () => 0,
    }, limitsFrom(() => 0, 0).read);
    await deps.fetch("https://api.github.com/", { signal: own.signal });
    own.abort();
    assert.equal(seen!.aborted, true);
  });

  it("counts from the first run when the token is refreshed", async () => {
    const h = harness();
    const { access } = await signedIn(h);
    const fetch = h.deps.fetch;
    const users: string[] = [];
    h.deps.fetch = (input, init) => {
      const url = new URL(input as string);
      if (url.pathname === "/user") {
        users.push(new Headers(init!.headers).get("authorization")!);
        return Promise.resolve(Response.json({}, { status: 401 }));
      }
      if (`POST ${url.pathname}` === tokenPath) {
        h.deps.clock.now += 40_000;
      }
      return fetch(input, init);
    };
    const answer = await rpc(h, access, call("tools/call",
      { name: "publish_plan", arguments: { manifest: one } }));
    const { result } = await answer.json() as
      { result: { structuredContent: Answer } };
    assert.equal(result.structuredContent.message, planSlow);
    assert.deepEqual([...new Set(users)], ["Bearer ghu_secret1"]);
  });
});
