import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fakeFetch, jobId, type Reply, tokenAnswer } from "./fixtures.test.ts";
import { WorkerApi, type WorkerCallError } from "./worker-api.ts";

function api(...replies: Reply[]) {
  const fake = fakeFetch(...replies);
  const waits: number[] = [];
  const lines: string[] = [];
  const worker = new WorkerApi({
    base: "https://w.example",
    key: "host-key-1",
    fetch: fake.fetch,
    wait: (seconds) => {
      waits.push(seconds);
      return Promise.resolve();
    },
    log: (line) => lines.push(line),
  });
  return { worker, requests: fake.requests, waits, lines };
}

describe("WorkerApi", () => {
  it("mints a job token with the host key and no redirects", async () => {
    const h = api(Response.json(tokenAnswer));
    assert.deepEqual(await h.worker.token(jobId), {
      token: "ghs_secret",
      expiresAt: Date.parse("2026-11-30T13:00:00Z"),
      bot: { login: "nibfin-octo[bot]", id: 99 },
    });
    const [{ url, init }] = h.requests;
    assert.equal(url, `https://w.example/jobs/${jobId}/token`);
    assert.equal(init.method, "POST");
    assert.equal(init.redirect, "error");
    assert.equal(init.body, undefined);
    assert.deepEqual(init.headers, { authorization: "Bearer host-key-1" });
  });

  const proposal = {
    project: { id: "11111111-2222-4333-8444-555555555555", name: "Plan" },
    version: 2,
    markdown: "## 1. Goals\n",
  };

  it("reads a job's Proposal, or none", async () => {
    const h = api(Response.json({ proposal }), Response.json({ proposal: null }));
    assert.deepEqual(await h.worker.proposal(jobId), proposal);
    assert.equal(await h.worker.proposal(jobId), undefined);
    const [{ url, init }] = h.requests;
    assert.equal(url, `https://w.example/jobs/${jobId}/proposal`);
    assert.equal(init.method, "GET");
    assert.equal(init.redirect, "error");
    assert.deepEqual(init.headers, { authorization: "Bearer host-key-1" });
  });

  it("takes a Worker without the endpoint for no Proposal", async () => {
    const missing = () => Response.json({ code: "NOT_FOUND" }, { status: 404 });
    const h = api(missing(), missing(), missing(), missing());
    assert.equal(await h.worker.proposal(jobId), undefined);
    assert.match(h.lines.at(-1)!, /no Proposal endpoint/);
  });

  it("refuses an unusable Proposal and keeps any other failure", async () => {
    for (const broken of [
      undefined,
      { ...proposal, version: 0 },
      { ...proposal, project: undefined },
      { ...proposal, project: { id: "x", name: "Plan" } },
      { ...proposal, project: { id: proposal.project.id } },
      { ...proposal, markdown: 1 },
      { ...proposal, markdown: "a".repeat(2 * 1024 * 1024) },
    ]) {
      const h = api(Response.json({ proposal: broken }));
      await assert.rejects(h.worker.proposal(jobId), (error: WorkerCallError) =>
        error.code === "HOST_WORKER_ANSWER_INVALID");
    }
    const empty = api(new Response(""));
    await assert.rejects(empty.worker.proposal(jobId), /without a usable Proposal/);
    const down = () => Response.json({ code: "GITHUB_UNAVAILABLE" }, { status: 502 });
    const h = api(down(), down(), down(), down());
    await assert.rejects(h.worker.proposal(jobId), (error: WorkerCallError) =>
      error.code === "GITHUB_UNAVAILABLE");
  });

  it("acks a job with its result as JSON", async () => {
    const h = api(Response.json({ state: "done" }));
    await h.worker.done(jobId, "success");
    const [{ url, init }] = h.requests;
    assert.equal(url, `https://w.example/jobs/${jobId}/done`);
    assert.equal(init.body, JSON.stringify({ result: "success" }));
    assert.deepEqual(init.headers, {
      authorization: "Bearer host-key-1",
      "content-type": "application/json",
    });
  });

  it("retries any failure 3 times with k² s waits, keeping the code", async () => {
    const refused = () => Response.json({ code: "JOB_NOT_YOURS" }, { status: 403 });
    const h = api(new Error("socket hang up"), refused(), refused(), refused());
    await assert.rejects(h.worker.token(jobId), (error: WorkerCallError) =>
      error.code === "JOB_NOT_YOURS" && error.status === 403);
    assert.deepEqual(h.waits, [1, 4, 9]);
    assert.match(h.lines[0], /\(retry 1 of 3\): socket hang up; waiting 1 s$/);
    assert.match(h.lines[1], /\(retry 2 of 3\): 403 JOB_NOT_YOURS; waiting 4 s$/);
  });

  it("succeeds on a later try", async () => {
    const h = api(new Response("oops", { status: 502 }), Response.json({}));
    assert.deepEqual(await h.worker.call("POST", "/jobs", { a: 1 }),
      { status: 200, body: {} });
    assert.match(h.lines[0], /\(retry 1 of 3\): 502; waiting 1 s$/);
  });

  it("reports a Worker it never reached", async () => {
    const h = api(new Error("a"), new Error("b"), new Error("c"), "d");
    await assert.rejects(h.worker.done(jobId, "success"), (error: WorkerCallError) =>
      error.code === "HOST_WORKER_UNREACHABLE" && error.status === undefined &&
      /after 4 tries: d$/.test(error.message));
  });

  it("makes no further try once its signal is aborted", async () => {
    for (const when of ["during a try", "during a wait"]) {
      const stop = new AbortController();
      const fake = fakeFetch(new Error("a"), new Error("never"));
      const waits: number[] = [];
      const worker = new WorkerApi({
        base: "https://w.example",
        key: "k",
        fetch: (input, init) => {
          if (when === "during a try") {
            stop.abort();
            assert.equal(init?.signal?.aborted, true);
          }
          return fake.fetch(input, init);
        },
        wait: (seconds) => {
          waits.push(seconds);
          stop.abort();
          return Promise.resolve();
        },
        log: () => {},
      });
      await assert.rejects(
        worker.call("POST", "/jobs", {}, stop.signal),
        /after 1 tries: a$/,
      );
      assert.equal(fake.requests.length, 1);
      assert.deepEqual(waits, when === "during a try" ? [] : [1]);
    }
  });

  it("refuses an answer without a code or without a usable token", async () => {
    const plain = () => new Response("bad", { status: 500 });
    const h = api(plain(), plain(), plain(), plain());
    await assert.rejects(h.worker.done(jobId, "x"), /HOST_WORKER_ANSWER_INVALID|500/);
    for (const body of [
      null,
      { ...tokenAnswer, token: "a b" },
      { ...tokenAnswer, expires_at: "soon" },
      { ...tokenAnswer, expires_at: 5 },
      { ...tokenAnswer, bot: { login: "octo", id: 1 } },
      { ...tokenAnswer, bot: { login: 5, id: 1 } },
      { ...tokenAnswer, bot: { login: "a[bot]", id: "1" } },
      { ...tokenAnswer, bot: null },
    ]) {
      const t = api(Response.json(body));
      await assert.rejects(t.worker.token(jobId), (error: WorkerCallError) =>
        error.code === "HOST_WORKER_ANSWER_INVALID" && error.status === 200);
    }
  });
});
