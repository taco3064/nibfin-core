import assert from "node:assert/strict";
import { request } from "node:http";
import { access, mkdir, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { makeTempDir } from "../agent/fake-cli.test.ts";
import { jobId } from "./fixtures.test.ts";
import type { HostJob } from "./job.ts";
import { maxBodyBytes, openJobSocket, socketName, wakeOf } from "./job-socket.ts";
import type { WorkerAnswer } from "./worker-api.ts";

const job: HostJob = {
  id: jobId, repo: "Octo/App", issue: 3, stage: "deliver", provider: "claude",
  writers: [], unconditional: true,
};

/**
 * One request over the Unix socket at `path`, connected by its name inside its
 * directory, as a path over 108 bytes cannot be connected to directly.
 */
export function ask(
  path: string,
  method: string,
  route: string,
  body?: string,
): Promise<{ status: number; body: unknown }> {
  return new Promise((resolve, reject) => {
    const cwd = process.cwd();
    process.chdir(dirname(path));
    const req = request({ socketPath: basename(path), method, path: route }, (res) => {
      let text = "";
      res.setEncoding("utf8").on("data", (chunk: string) => (text += chunk));
      res.on("end", () => resolve({ status: res.statusCode!, body: JSON.parse(text) }));
    });
    process.chdir(cwd);
    req.on("error", reject);
    req.end(body);
  });
}

/** Serves a job socket; it is closed when the test ends, even on a failure. */
async function serve(
  t: TestContext,
  answer: (method: string, path: string, body?: unknown) => Promise<WorkerAnswer>,
  served: HostJob = job,
) {
  const dir = await makeTempDir("host-socket-");
  // A deep directory: the absolute socket path is over 108 bytes.
  const out = join(dir, "x".repeat(60), "jobs", jobId, "out");
  await mkdir(out, { recursive: true });
  const path = join(out, socketName);
  await writeFile(path, "leftover");
  const calls: unknown[][] = [];
  const lines: string[] = [];
  const socket = await openJobSocket(path, {
    job: served,
    call: (...args) => {
      calls.push(args);
      return answer(...args);
    },
    log: (line) => lines.push(line),
  });
  t.after(() => socket.close());
  return { path, socket, calls, lines };
}

describe("the job socket", () => {
  it("passes this job's token through and relays wakes in scope", async (t) => {
    const h = await serve(t, (_method, path) =>
      Promise.resolve(path === "/jobs"
        ? { status: 202, body: { state: "queued", id: "q" } }
        : { status: 200, body: { token: "t" } }));
    assert.ok(h.path.length > 108);
    assert.deepEqual(await ask(h.path, "POST", "/token"),
      { status: 200, body: { token: "t" } });
    const own = { repo: "octo/app", issue: 9, stage: "review", reason: "ci-failure",
      assignee: 5, extra: true };
    assert.deepEqual(await ask(h.path, "POST", "/jobs", JSON.stringify(own)),
      { status: 202, body: { state: "queued", id: "q" } });
    const other = { repo: "octo/lib", issue: 2, stage: "route", assignee: null };
    assert.equal((await ask(h.path, "POST", "/jobs", JSON.stringify(other))).status, 202);
    assert.deepEqual(h.calls, [
      ["POST", `/jobs/${jobId}/token`],
      ["POST", "/jobs", { repo: "octo/app", issue: 9, stage: "review",
        reason: "ci-failure", assignee: 5 }],
      ["POST", "/jobs", { repo: "octo/lib", issue: 2, stage: "route", assignee: null }],
    ]);
    assert.deepEqual(h.lines.map((l) => JSON.parse(l) as unknown), [
      { code: "HOST_SOCKET_RELAYED", path: "/token", status: 200 },
      { code: "HOST_SOCKET_RELAYED", path: "/jobs", status: 202 },
      { code: "HOST_SOCKET_RELAYED", path: "/jobs", status: 202 },
    ]);
    await h.socket.close();
    await assert.rejects(access(h.path), /ENOENT/);
  });

  it("refuses wakes out of scope, bad bodies, other paths and big bodies", async (t) => {
    const h = await serve(t, () => Promise.reject(new Error("Worker down")));
    const wake = (body: unknown) =>
      ask(h.path, "POST", "/jobs", JSON.stringify(body)).then((r) => r.status);
    assert.equal(await wake({ repo: "octo/lib", issue: 2, stage: "deliver" }), 403);
    assert.equal(
      await wake({ repo: "octo/lib", issue: 2, stage: "route", reason: "x" }), 403);
    assert.equal(await wake({ repo: "octo/app", issue: 0, stage: "route" }), 400);
    assert.equal((await ask(h.path, "POST", "/jobs", "{")).status, 400);
    assert.equal((await ask(h.path, "POST", "/jobs", "null")).status, 400);
    assert.equal((await ask(h.path, "GET", "/token")).status, 404);
    assert.equal((await ask(h.path, "POST", "/x")).status, 404);
    const big = JSON.stringify({ pad: "x".repeat(maxBodyBytes) });
    assert.deepEqual(await ask(h.path, "POST", "/jobs", big), {
      status: 413,
      body: { code: "BODY_TOO_LARGE", message: `The body is over ${maxBodyBytes} bytes` },
    });
    assert.deepEqual(await ask(h.path, "POST", "/token"), {
      status: 502,
      body: { code: "HOST_WORKER_UNREACHABLE", message: "Worker down" },
    });
    assert.deepEqual(JSON.parse(h.lines[0]),
      { code: "HOST_WAKE_OUT_OF_SCOPE", path: "/jobs", status: 403 });
    assert.equal(h.calls.length, 1);
    await h.socket.close();
  });

  it("fails when the socket cannot be bound", async () => {
    const dir = await makeTempDir("host-socket-");
    await assert.rejects(
      openJobSocket(join(dir, "missing", socketName), {
        job, call: () => assert.fail(), log: () => undefined,
      }),
      /ENOENT/,
    );
    assert.equal(process.cwd().endsWith("missing"), false);
  });
});

describe("POST /limit", () => {
  const set = (path: string, body: string) => ask(path, "POST", "/limit", body);

  it("relays the minutes of a verification pass for its own job", async (t) => {
    const calls = await serve(t,
      () => Promise.resolve({ status: 200, body: { state: "limit" } }),
      { ...job, stage: "verify", issue: undefined });
    assert.equal((await set(calls.path, '{"minutes":5,"job":"x"}')).status, 200);
    for (const body of ["{", "null", '{"minutes":0}', '{"minutes":"5"}']) {
      assert.equal((await set(calls.path, body)).status, 400);
    }
    assert.deepEqual(calls.calls,
      [["POST", `/jobs/${jobId}/limit`, { minutes: 5 }]]);
  });

  it("is refused for any other job", async (t) => {
    const target = "a".repeat(40);
    for (const other of [
      job,
      { ...job, stage: "verify" as const, verifyStage: { stage: "test" as const,
        target } },
    ]) {
      const h = await serve(t, () => assert.fail(), other);
      assert.equal((await set(h.path, '{"minutes":5}')).status, 403);
      await h.socket.close();
    }
  });
});

describe("wakeOf", () => {
  it("compares repositories without case", () => {
    assert.deepEqual(wakeOf('{"repo":"OCTO/app","issue":1,"stage":"shape"}', job),
      { repo: "OCTO/app", issue: 1, stage: "shape" });
  });

  const titled = (body: Record<string, unknown>) =>
    wakeOf(JSON.stringify({ issue: 1, stage: "shape", title: "Add it", ...body }), job);

  it("relays the title of an Issue of the job's own repository", () => {
    assert.deepEqual(titled({ repo: "OCTO/app" }),
      { repo: "OCTO/app", issue: 1, stage: "shape", title: "Add it" });
  });

  it("leaves out every other title, never refusing the wake for it", () => {
    for (const title of ["", "  ", "x".repeat(257), 7, null, ["Add it"]]) {
      assert.deepEqual(titled({ repo: "octo/app", title }),
        { repo: "octo/app", issue: 1, stage: "shape" });
    }
    assert.deepEqual(titled({ repo: "octo/lib", stage: "route" }),
      { repo: "octo/lib", issue: 1, stage: "route" });
    assert.deepEqual(titled({ repo: "octo/app", issue: undefined, stage: "verify" }),
      { repo: "octo/app", stage: "verify" });
  });
});

describe("wakeOf a verify wake", () => {
  const wake = (body: Record<string, unknown>) =>
    wakeOf(JSON.stringify({ stage: "verify", ...body }), job);

  it("keeps the stage a host is to run, and refuses any other", () => {
    const verifyStage = { stage: "test", target: "a".repeat(40), timeoutMinutes: 5 };
    assert.deepEqual(wake({ repo: "octo/app", verifyStage }),
      { repo: "octo/app", stage: "verify", verifyStage });
    assert.throws(() => wake({ repo: "octo/app", verifyStage: {} }),
      { code: "BODY_INVALID" });
  });

  it("takes only the job's own repository and nothing else", () => {
    assert.deepEqual(wake({ repo: "octo/app" }),
      { repo: "octo/app", stage: "verify" });
    assert.throws(() => wake({ repo: "octo/lib" }),
      { code: "HOST_WAKE_OUT_OF_SCOPE" });
    for (const extra of [{ issue: 1 }, { reason: "x" }, { assignee: null }]) {
      assert.throws(() => wake({ repo: "octo/app", ...extra }),
        { code: "BODY_INVALID" });
    }
  });
});
