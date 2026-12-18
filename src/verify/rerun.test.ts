import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { failure, type Handler, networkError } from "../github/fake-github.test.ts";
import { freshReads } from "../github/index.ts";
import { commit, fakeLine, line } from "./fake-line.test.ts";
import type { VerifyStage } from "./line.ts";
import { describeResult, parseProgress } from "./round.ts";
import { type PassOptions, runVerification } from "./run.ts";

const repo = { owner: "acme", repo: "app" };
const head = commit("c");
const next = commit("d");
const base = "/repos/acme/app";
const minute = 60 * 1000;
const jobId = "0f8b6a52-3c1d-4e7f-9a2b-5c6d7e8f9a0b";
const otherJob = "1f8b6a52-3c1d-4e7f-9a2b-5c6d7e8f9a0b";

/** A line whose pass runs `later` minutes after the fake GitHub's time. */
function world(config = line()) {
  const t = fakeLine(config);
  const logs: string[] = [];
  const limits: number[] = [];
  const requested: VerifyStage[] = [];
  /** What the next requests for a stage job answer. */
  const refusals: boolean[] = [];
  const clock = { later: 0 };
  const run = (options: PassOptions = {}) => {
    freshReads(t.github.client);
    return runVerification(
      t.github.client,
      repo,
      (stage) => {
        if (refusals.shift()) {
          return Promise.reject(new Error("WORKER_REFUSED"));
        }
        requested.push(stage);
        return Promise.resolve();
      },
      (l) => void logs.push(l),
      {
        now: () => Date.now() + clock.later * minute,
        requestLimit: (minutes) => {
          limits.push(minutes);
          return Promise.resolve();
        },
        ...options,
      },
    );
  };
  const description = (sha = head) => t.status(sha)?.[1];
  const last = () => t.world.runs.at(-1)!;
  const fail = async (conclusion = "failure") => {
    t.finish(conclusion);
    await run();
  };
  const body = () => t.world.issues[0].body;
  const posts = (suffix: string) =>
    t.github.calls.filter((c) => c.method === "POST" && c.path.endsWith(suffix));
  const set = (key: string, handler: Handler) => t.github.routes.set(key, handler);
  /** What the host that ran a stage writes. */
  const result = (id: string, code?: string) => t.addStatus(head, {
    state: "pending", description: describeResult("test", { jobId: id, code }),
  });
  const merge = () => void t.world.commits.unshift(next);
  const pending = (text: string) =>
    t.addStatus(head, { state: "pending", description: text });
  return {
    ...t, logs, limits, requested, refusals, clock, run, description, last, fail,
    body, posts, set, result, merge, pending,
  };
}

type World = ReturnType<typeof world>;

const dispatches = "/dispatches";
const page = (id: number) => `https://github.com/acme/app/actions/runs/${id}`;

/** Makes the dispatch answer `answers` in turn, then start runs again. */
function dispatchAnswers(t: World, ...answers: Array<Handler | undefined>) {
  const key = `POST ${base}/actions/workflows/test.yml/dispatches`;
  const real = t.github.routes.get(key) as Handler;
  t.set(key, (request) => (answers.shift() ?? real)(request));
}

const refused: Handler = () => failure(422, "refused");

/** One start the client gives up on: it sends a refused request four times. */
const refusedStart = [refused, refused, refused, refused];
/** The same, with `last` as the answer to the fourth request. */
const lastStart = (last: Handler) => [refused, refused, refused, last];

describe("the marks of a status description", () => {
  it("keep the stage and run id and fit a status", () => {
    const file = `${"w".repeat(90)}…`;
    const longest = `deploy ${file} (restart, timeout): run 9007199254740991`;
    assert.ok(longest.length <= 140);
    assert.deepEqual(parseProgress(longest), {
      stage: "deploy", kind: "run", runId: 9007199254740991, again: "restart",
      timeout: true,
    });
    assert.deepEqual(parseProgress("test a.yml (timeout): run 5"),
      { stage: "test", kind: "run", runId: 5, timeout: true });
    assert.deepEqual(parseProgress("test a.yml (restart): dispatching"),
      { stage: "test", kind: "dispatching", again: "restart" });
    assert.deepEqual(parseProgress("e2e run (rerun): queued"),
      { stage: "e2e", kind: "queued", again: "rerun" });
  });
});

describe("a workflow stage that fails", () => {
  it("is rerun once and goes on when the rerun passes", async () => {
    const t = world(line(["test", "deploy"]));
    await t.run();
    const { id } = t.last();
    await t.fail();
    assert.equal(t.description(), `test test.yml (rerun): run ${id}`);
    assert.equal(t.posts("/rerun-failed-jobs").length, 1);
    await t.fail("success");
    assert.deepEqual(t.world.dispatched, ["test.yml", "deploy.yml"]);
    assert.deepEqual(t.world.issues, []);
    assert.ok(t.limits.every((minutes) => minutes === 15));
  });

  it("reports both attempts when the rerun fails too", async () => {
    const t = world();
    await t.run();
    const { id } = t.last();
    await t.fail();
    await t.fail("cancelled");
    assert.match(t.body(), /The run concluded `cancelled`/);
    assert.ok(t.body().includes(`- First: ${page(id)}/attempts/1\n`));
    assert.ok(t.body().includes(`- Second: ${page(id)}/attempts/2\n`));
    assert.equal(t.status()![0], "failure");
  });

  it("reruns all jobs when GitHub refuses to rerun the failed ones", async () => {
    const t = world();
    await t.run();
    const { id } = t.last();
    t.refuse(`POST ${base}/actions/runs/${id}/rerun-failed-jobs`);
    await t.fail();
    assert.equal(t.posts(`/runs/${id}/rerun`).length, 1);
    assert.equal(t.description(), `test test.yml (rerun): run ${id}`);
  });

  it("fails twice when both rerun requests are refused", async () => {
    const t = world();
    await t.run();
    const { id } = t.last();
    t.refuse(`POST ${base}/actions/runs/${id}/rerun-failed-jobs`);
    t.refuse(`POST ${base}/actions/runs/${id}/rerun`);
    await t.fail();
    assert.match(t.body(), /- Second: The rerun was refused\n```text\nGITHUB_WRITE/);
    assert.equal(t.body().match(/GITHUB_WRITE_REJECTED/g)!.length, 2);
  });

  it("takes a refused rerun that runs anyway as started", async () => {
    const t = world();
    await t.run();
    const run = t.last();
    t.set(`POST ${base}/actions/runs/${run.id}/rerun-failed-jobs`, () => {
      Object.assign(run, { status: "queued", run_attempt: 2 });
      return failure(403);
    });
    await t.fail();
    assert.equal(t.posts(`/runs/${run.id}/rerun`).length, 0);
    assert.equal(t.description(), `test test.yml (rerun): run ${run.id}`);
  });

  it("asks for all jobs when the refusal cannot be checked", async () => {
    const t = world();
    await t.run();
    const run = t.last();
    let reads = 0;
    t.set(`GET ${base}/actions/runs/${run.id}`, () =>
      (++reads > 1 ? failure(403) : { data: run }));
    t.refuse(`POST ${base}/actions/runs/${run.id}/rerun-failed-jobs`);
    await t.fail();
    assert.equal(t.posts(`/runs/${run.id}/rerun`).length, 1);
    assert.equal(t.description(), `test test.yml (rerun): run ${run.id}`);
  });

  it("leaves the executions out when the statuses cannot be read", async () => {
    const t = world();
    const key = `GET ${base}/commits/${head}/statuses`;
    const real = t.github.routes.get(key) as Handler;
    let left = 0;
    t.set(key, (request) => (left-- > 0 ? failure(403) : real(request)));
    // The stage runs are read first, then the executions.
    dispatchAnswers(t, ...refusedStart, ...lastStart(() => {
      left = 8;
      return failure(422);
    }));
    await t.run();
    assert.doesNotMatch(t.body(), /Executions of the stage/);
    assert.equal(t.status()![0], "failure");
  });

  it("ends a rerun GitHub never shows at the limit", async () => {
    const t = world();
    await t.run();
    const run = t.last();
    t.set(`POST ${base}/actions/runs/${run.id}/rerun-failed-jobs`,
      () => failure(502));
    await t.fail();
    assert.equal(t.description(), `test test.yml (rerun): run ${run.id}`);
    await t.run();
    assert.equal(t.status()![0], "pending");
    t.clock.later = 16;
    await t.run();
    assert.match(t.body(), /- Second: The rerun did not start within the limit/);
  });

  it("records an attempt it did not know before anything else", async () => {
    for (const marks of ["", " (timeout)", " (restart)", " (restart, timeout)"]) {
      const t = world();
      const run = t.addRun("test.yml");
      run.run_attempt = 2;
      t.pending(`test test.yml${marks}: run ${run.id}`);
      t.clock.later = 6;
      await t.run();
      assert.equal(t.description(), `test test.yml (rerun): run ${run.id}`);
      assert.deepEqual(t.posts("cancel"), []);
    }
  });

  it("follows a third attempt a person started under the rerun", async () => {
    const t = world();
    await t.run();
    const run = t.last();
    await t.fail();
    run.run_attempt = 3;
    await t.fail();
    assert.ok(t.body().includes(`- Second: ${page(run.id)}/attempts/3\n`));
  });
});

describe("a workflow stage that cannot start", () => {
  it("is dispatched a second time", async () => {
    const t = world();
    dispatchAnswers(t, ...refusedStart);
    await t.run();
    assert.equal(t.description(), `test test.yml (restart): run ${t.last().id}`);
    await t.fail();
    assert.match(t.body(),
      /- First: The start failed or could not be confirmed; its error is in/);
    assert.ok(t.body().includes(`- Second: ${page(t.last().id)}\n`));
  });

  it("says both starts failed", async () => {
    const t = world();
    dispatchAnswers(t, ...refusedStart, ...refusedStart);
    await t.run();
    assert.match(t.body(), /- First: The start failed or could not be confirmed\n```/);
    assert.match(t.body(), /- Second: The second start failed or could not be/);
    assert.equal(t.posts(dispatches).length, 8);
  });

  it("takes a run of the first dispatch as the first execution", async () => {
    const t = world();
    dispatchAnswers(t, ...lastStart(() => {
      t.addRun("test.yml");
      return failure(422);
    }));
    await t.run();
    assert.equal(t.description(), `test test.yml: run ${t.last().id}`);
    await t.fail();
    assert.equal(t.description(), `test test.yml (rerun): run ${t.last().id}`);
  });

  /** Makes the listing of runs fail from the `from`th call on. */
  function failListing(t: World, from: number) {
    const key = `GET ${base}/actions/workflows/test.yml/runs`;
    const real = t.github.routes.get(key) as Handler;
    let calls = 0;
    t.set(key, (request) => (++calls >= from ? failure(403) : real(request)));
  }

  it("dispatches nothing more when the runs cannot be listed", async () => {
    const t = world();
    dispatchAnswers(t, ...refusedStart);
    // The lookup before the dispatch, then one before each of its three re-sends.
    failListing(t, 5);
    await t.run();
    assert.equal(t.posts(dispatches).length, 4);
    assert.match(t.body(), /- Second: The second start failed/);
  });

  it("fails when the runs cannot be listed after the second dispatch", async () => {
    const t = world();
    dispatchAnswers(t, ...refusedStart, ...refusedStart);
    failListing(t, 9);
    await t.run();
    assert.match(t.body(), /- Second: The second start failed/);
  });

  for (const [name, after] of [["second", true], ["first", false]] as const) {
    it(`records a run that shows up as the ${name} dispatch's`, async () => {
      const t = world();
      let early: number | undefined;
      dispatchAnswers(t, ...refusedStart, ...lastStart(() => {
        const run = t.addRun("test.yml");
        if (!after) {
          const status = t.world.statuses.get(head)![0];
          run.created_at = new Date(Date.parse(status.created_at) - 1).toISOString();
        }
        early = run.id;
        return failure(422);
      }));
      await t.run();
      const marks = after ? " (restart)" : "";
      assert.equal(t.description(), `test test.yml${marks}: run ${early}`);
    });
  }

  it("links a first run found only later, and names a person's rerun", async () => {
    const t = world();
    dispatchAnswers(t, ...refusedStart);
    await t.run();
    const second = t.last();
    const times = t.world.statuses.get(head)!.map((s) => Date.parse(s.created_at));
    const late = t.addRun("test.yml");
    late.created_at = new Date(Math.min(...times) + 1).toISOString();
    Object.assign(second, { status: "completed", conclusion: "failure" });
    await t.run();
    assert.ok(t.body().includes(`its error is in that verification job's log (${
      page(late.id)})`));

    const person = world();
    dispatchAnswers(person, ...refusedStart);
    await person.run();
    const run = person.last();
    run.run_attempt = 2;
    await person.fail();
    await person.fail();
    assert.ok(person.body().includes(`- First: ${page(run.id)}/attempts/1\n`));
    assert.match(person.body(), /The first start of the stage also failed/);
  });

  it("looks for no first run without the statuses of both starts", async () => {
    const t = world();
    const run = t.addRun("test.yml");
    t.pending(`test test.yml (restart): run ${run.id}`);
    await t.fail();
    assert.match(t.body(), /job's log\n- Second/);
  });

  it("leaves out the link when it cannot be looked up", async () => {
    const t = world();
    dispatchAnswers(t, ...refusedStart);
    await t.run();
    t.set(`GET ${base}/actions/workflows/test.yml/runs`, () => failure(403));
    await t.fail();
    assert.match(t.body(), /job's log\n/);
  });

  describe("and whose pass stopped after writing the second start", () => {
    const resumed = (t: World) => {
      t.pending("test test.yml: dispatching");
      return () => t.pending("test test.yml (restart): dispatching");
    };

    it("sends the second dispatch when there is no run", async () => {
      const t = world();
      resumed(t)();
      await t.run();
      assert.equal(t.description(), `test test.yml (restart): run ${t.last().id}`);
    });

    it("records the run of either dispatch", async () => {
      for (const after of [true, false]) {
        const t = world();
        const second = resumed(t);
        const early = after ? undefined : t.addRun("test.yml");
        second();
        const run = early ?? t.addRun("test.yml");
        await t.run();
        const marks = after ? " (restart)" : "";
        assert.equal(t.description(), `test test.yml${marks}: run ${run.id}`);
        assert.deepEqual(t.world.dispatched, []);
      }
    });

    it("dispatches nothing when the runs cannot be listed", async () => {
      const t = world();
      resumed(t)();
      t.set(`GET ${base}/actions/workflows/test.yml/runs`, () => failure(403));
      await t.run();
      assert.deepEqual(t.world.dispatched, []);
      assert.match(t.body(), /its error is in that verification job's log\n- Second/);
    });

    it("is looked up the same way behind the head", async () => {
      const t = world();
      const second = resumed(t);
      second();
      const run = t.addRun("test.yml", head);
      t.merge();
      await t.run();
      assert.deepEqual(t.world.cancelled, [run.id]);
    });

    it("counts from its own time without a first status", async () => {
      const t = world();
      t.pending("test test.yml (restart): dispatching");
      await t.run();
      assert.equal(t.description(), `test test.yml (restart): run ${t.last().id}`);
    });
  });
});

describe("a run that cannot be read", () => {
  const unreadable = (t: World, times = Infinity) => {
    const run = t.last();
    let left = times;
    t.set(`GET ${base}/actions/runs/${run.id}`, () =>
      (left-- > 0 ? failure(403) : { data: run }));
    return run;
  };

  it("is read once more, and then goes on as it says", async () => {
    const t = world();
    await t.run();
    unreadable(t, 4);
    await t.fail("success");
    assert.deepEqual(t.status(), ["success", "verified: test"]);
  });

  it("is rerun once, and fails when it stays unreadable", async () => {
    const t = world();
    await t.run();
    const run = unreadable(t);
    await t.run();
    assert.equal(t.description(), `test test.yml (rerun): run ${run.id}`);
    await t.run();
    assert.match(t.body(), /GITHUB_READ_FAILED/);
  });

  it("says in the request that the rerun could not be started", async () => {
    const t = world();
    await t.run();
    const run = unreadable(t);
    t.refuse(`POST ${base}/actions/runs/${run.id}/rerun-failed-jobs`);
    await t.run();
    assert.ok(t.body().includes(
      `- First: The run could not be read: ${page(run.id)}\n`));
    assert.match(t.body(), /- Second: The rerun could not be started\n```text/);
  });

  it("reruns an unreadable deployment behind the head and waits", async () => {
    const t = world(line(["deploy"]));
    await t.run();
    const run = unreadable(t);
    t.merge();
    await t.run();
    assert.equal(t.description(), `deploy deploy.yml (rerun): run ${run.id}`);
    assert.equal(t.status(next), undefined);
  });
});

/**
 * A round whose last stage has just passed, where the next `times` reads of the first
 * stage's run fail, which the success reads.
 */
async function lastPassed(times: number) {
  const t = world(line(["test", "deploy"]));
  await t.run();
  const first = t.last();
  await t.fail("success");
  t.finish();
  let left = times;
  t.set(`GET ${base}/actions/runs/${first.id}`, () =>
    (left-- > 0 ? failure(403) : { data: first }));
  return t;
}

describe("an error after a stage passed", () => {
  it("is looked at once more", async () => {
    const t = await lastPassed(4);
    await t.run();
    assert.deepEqual(t.status(), ["success", "verified: test, deploy"]);
  });

  it("ends the round without executions when it happens again", async () => {
    const t = await lastPassed(8);
    await t.run();
    assert.equal(t.status()![0], "failure");
    assert.doesNotMatch(t.body(), /Executions of the stage/);
  });

  it("fails the job when the status then cannot be written", async () => {
    const t = await lastPassed(4);
    t.refuse(`POST ${base}/statuses/${head}`);
    await assert.rejects(t.run(), { code: "GITHUB_WRITE_REJECTED" });
  });
});

describe("the limit of a workflow stage", () => {
  it("cancels, forces and reruns a run that does not end", async () => {
    const t = world();
    await t.run();
    const run = t.last();
    t.clock.later = 10;
    await t.run();
    // The fake GitHub's clock runs a few seconds ahead, which rounds up a minute.
    assert.ok(t.limits.at(-1)! <= 6);
    let forced = 0;
    t.set(`POST ${base}/actions/runs/${run.id}/cancel`, () => ({ status: 202 }));
    t.set(`POST ${base}/actions/runs/${run.id}/force-cancel`, () => {
      forced += 1;
      return { status: 202 };
    });
    t.clock.later = 16;
    await t.run();
    assert.equal(t.description(), `test test.yml (timeout): run ${run.id}`);
    assert.equal(t.limits.at(-1), 5);
    // Still within the five minutes: the plain cancel is sent again.
    t.clock.later = 0;
    await t.run();
    assert.equal(forced, 0);
    t.clock.later = 6;
    await t.run();
    assert.equal(forced, 1);
    t.clock.later = 0;
    await t.fail("cancelled");
    assert.equal(t.description(), `test test.yml (rerun): run ${run.id}`);
    // The rerun has its own limit and is stopped by it too.
    t.set(`POST ${base}/actions/runs/${run.id}/cancel`, () => failure(403));
    t.clock.later = 16;
    await t.run();
    assert.equal(t.description(), `test test.yml (rerun, timeout): run ${run.id}`);
    assert.ok(t.logs.some((l) => l.startsWith(`Run ${run.id} was not cancelled`)));
    await t.fail("cancelled");
    const stopped = "(stopped by the limit of 15 minutes)";
    assert.ok(t.body().includes(`/attempts/1 ${stopped}`));
    assert.ok(t.body().includes(`/attempts/2 ${stopped}`));
  });

  it("names the stopped attempt after a person reran a second dispatch", async () => {
    const t = world();
    const run = t.addRun("test.yml");
    run.run_attempt = 2;
    Object.assign(run, { status: "completed", conclusion: "failure" });
    t.pending(`test test.yml (restart, timeout): run ${run.id}`);
    t.pending(`test test.yml (restart): run ${run.id}`);
    await t.run();
    await t.run();
    assert.ok(t.body().includes(
      `- First: ${page(run.id)}/attempts/1 (stopped by the limit of 15 minutes)\n`));
    assert.ok(t.body().includes(`- Second: ${page(run.id)}/attempts/2\n`));
  });

  it("counts a run that still passes as passed", async () => {
    const t = world();
    const run = t.addRun("test.yml");
    t.pending(`test test.yml (timeout): run ${run.id}`);
    await t.fail("success");
    assert.deepEqual(t.status(), ["success", "verified: test"]);
  });

  it("uses the stage's own limit and applies to a deployment behind the head",
    async () => {
      const t = world(JSON.stringify(
        { verify: { deploy: { workflow: "deploy.yml", timeoutMinutes: 30 } } }));
      await t.run();
      const run = t.last();
      assert.deepEqual(t.limits, [30]);
      t.merge();
      t.clock.later = 31;
      await t.run();
      assert.equal(t.description(), `deploy deploy.yml (timeout): run ${run.id}`);
      assert.deepEqual(t.world.cancelled, [run.id]);
    });

  it("goes on when the Worker does not take the limit", async () => {
    const t = world();
    await t.run({ requestLimit: () => Promise.reject(new Error("NOT_FOUND")) });
    assert.ok(t.logs.some((l) => l.startsWith("The Worker did not take")));
    assert.equal(t.world.dispatched.length, 1);
  });

  it("runs without a Worker to tell and on the clock of the host", async () => {
    const t = fakeLine(line());
    await runVerification(t.github.client, repo, () => assert.fail(), () => {});
    assert.equal(t.world.dispatched.length, 1);
  });
});

describe("a rerun behind the head", () => {
  for (const stage of ["test", "deploy"]) {
    it(`of ${stage} that GitHub does not show yet`, async () => {
      const t = world(line([stage]));
      const run = t.addRun(`${stage}.yml`, head);
      Object.assign(run, { status: "completed", conclusion: "failure" });
      t.pending(`${stage} ${stage}.yml (rerun): run ${run.id}`);
      t.merge();
      await t.run();
      const deploy = stage === "deploy";
      assert.equal(t.description() === `${stage} ${stage}.yml: superseded by ddddddd`,
        !deploy);
      assert.deepEqual(t.world.issues, []);
    });

    it(`of ${stage} that never started`, async () => {
      const t = world(line([stage]));
      const run = t.addRun(`${stage}.yml`, head);
      Object.assign(run, { status: "completed", conclusion: "failure" });
      t.pending(`${stage} ${stage}.yml (rerun): run ${run.id}`);
      t.merge();
      t.clock.later = 16;
      await t.run();
      assert.match(t.body(), /The rerun did not start within the limit/);
    });
  }

  it("of a stage the line no longer declares is not judged", async () => {
    const t = world();
    const run = t.addRun("e2e.yml", head);
    Object.assign(run, { status: "completed", conclusion: "failure" });
    t.pending(`e2e e2e.yml: run ${run.id}`);
    t.merge();
    await t.run();
    assert.match(t.description()!, /superseded/);
    assert.deepEqual(t.world.issues, []);
  });

  it("of a test that failed twice still fails the round", async () => {
    const t = world();
    await t.run();
    await t.fail();
    t.merge();
    await t.fail();
    assert.equal(t.status(head)![0], "failure");
    assert.match(t.body(), /attempts\/2/);
  });
});

const runLine = JSON.stringify({ verify: { test: { run: "npm test" } } });

describe("a run stage", () => {
  it("asks again for a refused first job, as the second execution", async () => {
    const t = world(runLine);
    t.refusals.push(true);
    await t.run();
    assert.equal(t.description(), "test run (rerun): queued");
    t.result(jobId, "JOB_FAILED");
    await t.run();
    assert.match(t.body(), /- First: The request for the first job was refused;/);
    assert.ok(t.body().includes(`- Second: job ${jobId}: \`nibfin host log`));
  });

  it("fails when both requests are refused", async () => {
    const t = world(runLine);
    t.refusals.push(true, true);
    await t.run();
    assert.match(t.body(), /The Worker refused the request for the stage's job/);
    assert.match(t.body(), /- First: The request for the job was refused\n```/);
    assert.match(t.body(), /- Second: The request for the job was refused\n```/);
  });

  it("fails when the second request after a failed job is refused", async () => {
    const t = world(runLine);
    await t.run();
    t.result(jobId, "JOB_FAILED");
    t.refusals.push(true);
    await t.run();
    assert.ok(t.body().includes(`- First: job ${jobId}`));
    assert.match(t.body(), /- Second: The request for the second job was refused\n```/);
  });

  it("fails when the second job, asked again, is refused", async () => {
    const t = world(runLine);
    t.pending("test run (rerun): queued");
    t.refusals.push(true);
    await t.run();
    assert.match(t.body(), /- First: The request for the job was refused;/);
    assert.match(t.body(), /- Second: The request for the second job was refused/);
  });

  it("keeps the mark of a second job that left no result", async () => {
    const t = world(runLine);
    t.pending("test run (rerun): queued");
    await t.run();
    assert.equal(t.description(), "test run (rerun): queued");
  });

  it("records a timeout once when its pass is redone", async () => {
    const t = world(runLine);
    await t.run();
    const reason = `timed-out:test:${head.slice(0, 7)}:${jobId}`;
    await t.run({ reason });
    await t.run({ reason });
    assert.equal(t.description(), "test run (rerun): queued");
    assert.deepEqual(t.world.issues, []);
    t.result(otherJob);
    await t.run({ reason });
    assert.equal(t.status()![0], "success");
  });

  it("reports two jobs, and the limit that stopped one", async () => {
    const t = world(runLine);
    await t.run();
    const reason = `timed-out:test:${head.slice(0, 7)}:${jobId}`;
    await t.run({ reason });
    assert.equal(t.description(), "test run (rerun): queued");
    t.result(otherJob, "JOB_FAILED");
    await t.run();
    assert.ok(t.body().includes(
      `- First: job ${jobId}: \`nibfin host log ${jobId}\` (stopped by the limit of ` +
      "15 minutes)"));
    assert.ok(t.body().includes(`- Second: job ${otherJob}`));
  });

  it("ignores a timeout that is not the one it waits for", async () => {
    for (const reason of [
      `timed-out:e2e:${head.slice(0, 7)}:${jobId}`,
      `timed-out:test:${next.slice(0, 7)}:${jobId}`,
      "commit:x",
    ]) {
      const t = world(runLine);
      await t.run();
      await t.run({ reason });
      assert.equal(t.description(), "test run: queued");
    }
    const t = world(runLine);
    await t.run();
    t.result(jobId);
    await t.run({ reason: `timed-out:test:${head.slice(0, 7)}:${jobId}` });
    assert.equal(t.status()![0], "success");
  });

  it("fails the job when the timeout cannot be recorded", async () => {
    const t = world(runLine);
    await t.run();
    t.refuse(`POST ${base}/statuses/${head}`);
    await assert.rejects(
      t.run({ reason: `timed-out:test:${head.slice(0, 7)}:${jobId}` }),
      { code: "GITHUB_WRITE_REJECTED" });
  });

  it("is not run again behind the head", async () => {
    const t = world(runLine);
    await t.run();
    t.result(jobId, "JOB_FAILED");
    t.merge();
    await t.run();
    assert.equal(t.description(), "test run: superseded by ddddddd");
  });
});

describe("a lost answer", () => {
  it("to the second dispatch is settled by the run it started", async () => {
    const t = world();
    dispatchAnswers(t, ...refusedStart, ...lastStart((request) => {
      t.addRun("test.yml");
      return networkError()(request);
    }));
    await t.run();
    assert.equal(t.description(), `test test.yml (restart): run ${t.last().id}`);
  });
});
