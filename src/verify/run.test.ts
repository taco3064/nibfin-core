import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { failure, type Handler, networkError } from "../github/fake-github.test.ts";
import { freshReads } from "../github/index.ts";
import { commit, fakeLine, line } from "./fake-line.test.ts";
import { runVerification } from "./run.ts";

/** A workflow-only line asks for no stage job. */
const noStage = () => assert.fail("no stage job expected");

const repo = { owner: "acme", repo: "app" };
const head = commit("c");
const previous = commit("a");
const title = "Verification failed: test (test.yml)";
const marker = `<!-- nibfin:verify-${head} -->`;
const base = "/repos/acme/app";

function world(stages: readonly string[] = ["test"]) {
  const t = fakeLine(line(stages));
  const logs: string[] = [];
  // Every job has its own client, so none keeps another's reads.
  const run = () => {
    freshReads(t.github.client);
    return runVerification(t.github.client, repo, noStage, (l) => void logs.push(l));
  };
  return { ...t, logs, run };
}

type World = ReturnType<typeof world>;

/** Starts a round and fails both executions of its first stage with `conclusion`. */
async function failedRound(t: World, conclusion = "failure") {
  await t.run();
  await failOnce(t, conclusion);
  t.finish(conclusion);
  await t.run();
}

/** Fails the newest run for the first time, so that the next pass reruns it. */
async function failOnce(t: World, conclusion = "failure") {
  t.finish(conclusion);
  await t.run();
}

const runId = (t: World) => t.world.runs.at(-1)!.id;

/** Fails the closed pull request list, which only the range of a request reads. */
function failClosedPulls(t: World) {
  const key = `GET ${base}/pulls`;
  const pulls = t.github.routes.get(key) as Handler;
  t.github.routes.set(key, (request) =>
    request.query.get("state") === "closed" ? failure(500) : pulls(request));
}

describe("a verification round", () => {
  it("dispatches one stage on the default branch and marks the head verified",
    async () => {
      const t = world();
      await t.run();
      assert.deepEqual(t.world.dispatched, ["test.yml"]);
      const sent = t.github.writes().find((c) => c.path.endsWith("/dispatches"))!;
      assert.deepEqual(sent.body, { ref: "main", return_run_details: true });
      assert.deepEqual(t.status(),
        ["pending", `test test.yml: run ${runId(t)}`]);
      // A wake while the run is in progress writes nothing.
      const writes = t.github.writes().length;
      await t.run();
      assert.equal(t.github.writes().length, writes);
      t.finish();
      await t.run();
      assert.deepEqual(t.status(), ["success", "verified: test"]);
      // The verified head needs nothing more.
      const after = t.github.writes().length;
      await t.run();
      assert.equal(t.github.writes().length, after);
      assert.match(t.logs.at(-1)!, /already has the result success/);
    });

  it("runs three stages in order, each only after the previous one passed",
    async () => {
      const t = world(["e2e", "test", "deploy"]);
      await t.run();
      assert.deepEqual(t.world.dispatched, ["test.yml"]);
      t.finish();
      await t.run();
      assert.deepEqual(t.world.dispatched, ["test.yml", "deploy.yml"]);
      await t.run();
      assert.equal(t.world.dispatched.length, 2);
      t.finish();
      await t.run();
      assert.deepEqual(t.world.dispatched, ["test.yml", "deploy.yml", "e2e.yml"]);
      t.finish();
      await t.run();
      assert.deepEqual(t.status(), ["success", "verified: test, deploy, e2e"]);
      assert.deepEqual(t.world.issues, []);
    });

  it("notes a stage that ran on another commit than its target", async () => {
    const t = world(["test", "deploy"]);
    await t.run();
    t.finish();
    await t.run();
    t.world.runs.at(-1)!.head_sha = commit("d");
    t.finish();
    await t.run();
    assert.deepEqual(t.status(head),
      ["success", "verified: test, deploy (deploy ran on ddddddd)"]);
  });

  it("ignores statuses of other accounts and other contexts", async () => {
    const t = world();
    t.addStatus(head, {
      state: "success", description: "x", creator: { id: 1 },
    });
    t.addStatus(head, { state: "success", description: "x", context: "ci" });
    t.addStatus(head, { state: "success", description: "x", creator: null });
    await t.run();
    assert.deepEqual(t.world.dispatched, ["test.yml"]);
  });

  it("starts again at the first stage for a description it does not know",
    async () => {
      for (const description of ["who knows", "e2e e2e.yml: run 5"]) {
        const t = world();
        t.addStatus(head, { state: "pending", description });
        await t.run();
        assert.deepEqual(t.world.dispatched, ["test.yml"]);
      }
    });

  it("keeps a long workflow name within a status description", async () => {
    const file = `${"w".repeat(120)}.yml`;
    const t = fakeLine(JSON.stringify({ verify: { test: { workflow: file } } }));
    t.github.routes.set(`GET ${base}/actions/workflows/${file}/runs`,
      { data: { workflow_runs: [] } });
    t.github.routes.set(`POST ${base}/actions/workflows/${file}/dispatches`,
      () => ({ data: { workflow_run_id: t.addRun(file).id } }));
    await runVerification(t.github.client, repo, noStage, () => {});
    const [state, description] = t.status()!;
    assert.equal(state, "pending");
    assert.ok(description.length <= 140);
    assert.match(description, /^test w+…: run \d+$/);
  });
});

describe("a failed verification round", () => {
  for (const [index, stage] of ["test", "deploy", "e2e"].entries()) {
    it(`files a request when ${stage} fails and dispatches no later stage`,
      async () => {
        const t = world(["test", "deploy", "e2e"]);
        await t.run();
        for (let passed = 0; passed < index; passed += 1) {
          t.finish();
          await t.run();
        }
        await failOnce(t, "cancelled");
        t.finish("cancelled");
        await t.run();
        assert.equal(t.world.dispatched.length, index + 1);
        assert.deepEqual(t.status(), ["failure", `${stage} ${stage}.yml failed`]);
        assert.equal(t.world.statuses.get(head)![0].target_url,
          t.world.runs.at(-1)!.html_url);
        const [issue] = t.world.issues;
        assert.equal(issue.title, `Verification failed: ${stage} (${stage}.yml)`);
        assert.deepEqual(issue.labels, [{ name: "request" }]);
        assert.deepEqual(issue.assignees.map((a) => a.login), ["acme"]);
        assert.match(issue.body, /The run concluded `cancelled`/);
        for (const run of t.world.runs) {
          assert.ok(issue.body.includes(`${run.html_url} ran on \`${head}\``));
        }
      });
  }

  it("names the range and the merged pull requests and Issues, changing none",
    async () => {
      const t = world();
      t.addStatus(previous, { state: "success", description: "verified: test" });
      t.world.pulls.push(
        { number: 12, ref: "nibfin/issue-7", mergeSha: head },
        { number: 11, ref: "feature", mergeSha: commit("b") },
        { number: 9, ref: "nibfin/issue-3", mergeSha: previous },
      );
      await failedRound(t);
      const [issue] = t.world.issues;
      assert.equal(issue.title, title);
      assert.ok(issue.body.startsWith(`${marker}\n`));
      assert.ok(issue.body.includes(`Target: \`${head}\``));
      assert.ok(issue.body.includes(`Previous verified commit: \`${previous}\``));
      assert.ok(issue.body.includes(`/compare/${previous}...${head}`));
      assert.match(issue.body, /merged in this range:\n- #11\n- #12\n\n/);
      assert.match(issue.body, /Issues merged in this range:\n- #7$/);
      // Assigned before it is labelled.
      const order = t.github.writes().map((c) => c.path.split("/").at(-1));
      assert.ok(order.indexOf("assignees") < order.indexOf("labels"));
      assert.ok(t.github.writes().every((c) => !/issues\/(7|3)\b/.test(c.path)));
    });

  it("assigns an organisation's request to the last merged Issue's Assignee",
    async () => {
      const t = world();
      t.world.owner = { login: "acme", type: "Organization" };
      t.world.pulls.push({ number: 12, ref: "nibfin/issue-7", mergeSha: head });
      t.addIssue({
        number: 7, state: "closed", assignees: [{ id: 5, login: "taco" }],
      });
      await failedRound(t);
      const request = t.world.issues.at(-1)!;
      assert.deepEqual(request.assignees.map((a) => a.login), ["taco"]);
      assert.match(request.body, /No verified commit was found in the 3 commits/);
    });

  /** A merged Issue branch; `hour` orders the merges. */
  const merged = (t: World, ref: string, hour: number, number = 20 + hour) =>
    t.world.pulls.push({
      number,
      ref: `nibfin/${ref}`,
      mergeSha: head,
      mergedAt: `2026-12-07T0${hour}:00:00Z`,
    });
  const delivered = (t: World, number: number, ...logins: string[]) =>
    t.addIssue({
      number,
      state: "closed",
      assignees: logins.map((login) => ({ id: login.length, login })),
    });
  const loginsOf = (issue: { assignees: Array<{ login: string }> }) =>
    issue.assignees.map((a) => a.login);

  for (const type of ["User", "Organization"]) {
    it(`assigns by merge time, not Issue number (${type} owner)`, async () => {
      const t = world();
      t.world.owner = { login: "acme", type };
      merged(t, "issue-9", 1);
      merged(t, "issue-7", 2);
      delivered(t, 9, "early");
      delivered(t, 7, "collaborator", "second");
      await failedRound(t);
      assert.deepEqual(loginsOf(t.world.issues.at(-1)!), ["collaborator"]);
      assert.match(t.world.issues.at(-1)!.body, /range:\n- #7\n- #9$/);
    });
  }

  it("counts an Issue from its latest merge, a CD fix included", async () => {
    const t = world();
    merged(t, "issue-7", 1);
    merged(t, "issue-9", 2);
    merged(t, "issue-7-cd-1", 3);
    delivered(t, 7, "fixer");
    delivered(t, 9, "other");
    await failedRound(t);
    assert.deepEqual(loginsOf(t.world.issues.at(-1)!), ["fixer"]);
  });

  it("takes the larger pull request of two merged at once", async () => {
    const t = world();
    merged(t, "issue-9", 1, 40);
    merged(t, "issue-7", 1, 41);
    delivered(t, 9, "lower");
    delivered(t, 7, "higher");
    await failedRound(t);
    assert.deepEqual(loginsOf(t.world.issues.at(-1)!), ["higher"]);
  });

  it("assigns the owner when only manual pull requests were merged", async () => {
    const t = world();
    t.world.pulls.push({ number: 11, ref: "feature", mergeSha: head });
    await failedRound(t);
    assert.deepEqual(loginsOf(t.world.issues.at(-1)!), ["acme"]);
  });

  it("goes back a merge when the last merged Issue has no Assignee", async () => {
    const t = world();
    merged(t, "issue-7", 1);
    merged(t, "issue-9", 2);
    delivered(t, 7, "previous");
    delivered(t, 9);
    await failedRound(t);
    assert.deepEqual(loginsOf(t.world.issues.at(-1)!), ["previous"]);
  });

  for (const [name, logins, expected] of [
    ["the previous Issue's Assignee", ["previous"], "previous"],
    ["the owner", [], "acme"],
  ] as const) {
    it(`skips a last merged number with no Issue, for ${name}`, async () => {
      const t = world();
      merged(t, "issue-7", 1);
      merged(t, "issue-9", 2);
      delivered(t, 7, ...logins);
      await failedRound(t);
      const request = t.world.issues.at(-1)!;
      assert.equal(request.title, title);
      assert.deepEqual(loginsOf(request), [expected]);
      assert.deepEqual(request.labels, [{ name: "request" }]);
    });
  }

  it("files no request while an Issue cannot be read", async () => {
    const t = world();
    merged(t, "issue-7", 1);
    merged(t, "issue-9", 2);
    delivered(t, 7, "previous");
    t.github.routes.set(`GET ${base}/issues/9`, failure(500));
    await t.run();
    await failOnce(t);
    t.finish("failure");
    await assert.rejects(t.run(), { code: "GITHUB_READ_FAILED" });
    assert.equal(t.world.issues.length, 1);
    assert.equal(t.status()![0], "pending");
  });

  it("makes the same choice for a request left without its Assignee", async () => {
    const t = world();
    merged(t, "issue-9", 1);
    merged(t, "issue-7", 2);
    delivered(t, 9, "early");
    delivered(t, 7, "collaborator");
    await t.run();
    await failOnce(t);
    t.finish("failure");
    const half = t.addIssue({ number: 1, title, body: `${marker}\nfailed` });
    await t.run();
    assert.deepEqual(loginsOf(half), ["collaborator"]);
    assert.deepEqual(half.labels, [{ name: "request" }]);
  });

  it("says a member must assign a request nobody can be chosen for", async () => {
    const t = world();
    t.world.owner = { login: "acme", type: "Organization" };
    await failedRound(t);
    const [request] = t.world.issues;
    assert.deepEqual(request.assignees, []);
    assert.deepEqual(request.labels, [{ name: "request" }]);
    assert.match(request.body, /a member must assign this request/);
    assert.match(request.body, /- None found/);
  });

  it("comments once on the newest open request with the same title", async () => {
    const t = world();
    const labels = [{ name: "request" }];
    const older = t.addIssue({ number: 1, title, labels: [...labels] });
    const newer = t.addIssue({ number: 2, title, labels: [...labels] });
    await failedRound(t);
    assert.equal(t.world.issues.length, 2);
    assert.equal(older.comments.length, 0);
    assert.equal(newer.comments.length, 1);
    assert.ok(newer.comments[0].body.startsWith(`${marker}\nVerification failed`));
    assert.deepEqual(newer.labels, labels);
    assert.deepEqual(newer.assignees, []);
    assert.equal(t.world.statuses.get(head)![0].target_url,
      t.world.runs[0].html_url);
  });

  for (const [name, earlier] of [
    ["half-made by an earlier round", `<!-- nibfin:verify-${previous} -->\nx`],
    ["whose request label a person removed", "x"],
  ]) {
    it(`leaves an unlabelled Issue ${name} alone and opens its own`, async () => {
      const t = world();
      const old = t.addIssue({ number: 1, title, body: earlier });
      await failedRound(t);
      assert.equal(t.world.issues.length, 2);
      assert.deepEqual([old.comments, old.labels, old.assignees], [[], [], []]);
      assert.deepEqual(t.world.issues[1].labels, [{ name: "request" }]);
    });
  }

  it("quotes a refused dispatch and links the request from the status", async () => {
    const t = world();
    t.world.dispatchAnswer =
      failure(422, "Workflow does not have 'workflow_dispatch' ``` trigger");
    await t.run();
    const [request] = t.world.issues;
    assert.match(request.body, /GitHub refused to start the workflow/);
    assert.match(request.body, /````text\nGITHUB_WRITE_REJECTED: .*HTTP 422/);
    assert.match(request.body, /Stage runs of this round:\n- None/);
    assert.deepEqual(t.status(), ["failure", "test test.yml failed"]);
    assert.equal(t.world.statuses.get(head)![0].target_url, request.html_url);
  });

  it("refuses a workflow GitHub does not know the same way", async () => {
    const t = world();
    const path = `${base}/actions/workflows/test.yml`;
    t.github.routes.set(`GET ${path}/runs`, failure(404, "Not Found"));
    t.world.dispatchAnswer = failure(404, "Not Found");
    await t.run();
    assert.match(t.world.issues[0].body, /GitHub refused to start the workflow/);
  });

  it("does not take an unconfirmed dispatch for a start", async () => {
    const t = world();
    t.world.dispatchAnswer = failure(502, "Bad gateway");
    await t.run();
    const [request] = t.world.issues;
    assert.match(request.body, /could not be confirmed/);
    assert.match(request.body, /GITHUB_WRITE_UNCONFIRMED/);
    assert.match(request.body, /This looks temporary/);
    assert.equal(t.status()![0], "failure");
  });

  it("ends the round when a dispatch gives no run id and no run is listed",
    async () => {
      const t = world();
      t.world.dispatchAnswer = { status: 204 };
      await t.run();
      assert.match(t.world.issues[0].body, /GITHUB_WRITE_UNCONFIRMED/);
      assert.equal(t.status()![0], "failure");
    });

  it("ends the round when the run cannot be read or rerun", async () => {
    const t = world();
    await t.run();
    const id = runId(t);
    t.github.routes.set(`GET ${base}/actions/runs/${id}`, failure(500));
    t.refuse(`POST ${base}/actions/runs/${id}/rerun-failed-jobs`);
    await t.run();
    const [request] = t.world.issues;
    assert.match(request.body, /The verification job could not continue/);
    assert.match(request.body, /GITHUB_READ_FAILED/);
    assert.ok(request.body.includes("ran on an unread commit"));
    assert.deepEqual(t.status(), ["failure", "test test.yml failed"]);
  });

  it("still files the request when the range cannot be read", async () => {
    const t = world();
    await t.run();
    await failOnce(t);
    t.finish("failure");
    failClosedPulls(t);
    await t.run();
    assert.match(t.world.issues[0].body, /could not be read:\n```text/);
    assert.equal(t.status()![0], "failure");
  });

  for (const key of [
    `POST ${base}/issues`,
    `POST ${base}/statuses/${head}`,
  ]) {
    it(`fails the job and keeps the target pending when ${key} is refused`,
      async () => {
        const t = world();
        await t.run();
        await failOnce(t);
        t.finish("failure");
        t.refuse(key);
        await assert.rejects(t.run(), { code: "GITHUB_WRITE_REJECTED" });
        assert.equal(t.status()![0], "pending");
      });
  }

  it("files nothing when the first status write is refused", async () => {
    const t = world();
    t.refuse(`POST ${base}/statuses/${head}`);
    await assert.rejects(t.run(), { code: "GITHUB_WRITE_REJECTED" });
    assert.deepEqual(t.world.issues, []);
    assert.deepEqual(t.world.dispatched, []);
  });
});

describe("a redone verification job", () => {
  const dispatching = { state: "pending", description: "test test.yml: dispatching" };

  it("dispatches after a crash between the status and the dispatch", async () => {
    const t = world();
    // A run from before the status is not this round's.
    t.addRun("test.yml");
    t.addStatus(head, dispatching);
    await t.run();
    assert.deepEqual(t.world.dispatched, ["test.yml"]);
    assert.deepEqual(t.status(), ["pending", `test test.yml: run ${runId(t)}`]);
  });

  it("adopts the oldest run since the status instead of dispatching again",
    async () => {
      const t = world();
      t.addStatus(head, dispatching);
      const first = t.addRun("test.yml");
      t.addRun("test.yml");
      await t.run();
      assert.deepEqual(t.world.dispatched, []);
      assert.deepEqual(t.status(), ["pending", `test test.yml: run ${first.id}`]);
    });

  it("looks the run up when the dispatch answer has no id", async () => {
    const t = world();
    t.world.answersRunId = false;
    await t.run();
    assert.deepEqual(t.status(), ["pending", `test test.yml: run ${runId(t)}`]);
  });

  it("reads before re-sending a dispatch whose answer was lost", async () => {
    const t = world();
    t.github.routes.set(`POST ${base}/actions/workflows/test.yml/dispatches`,
      (request) => {
        t.addRun("test.yml");
        return networkError()(request);
      });
    await t.run();
    assert.equal(t.world.runs.length, 1);
    assert.equal(t.status()![0], "pending");
  });

  it("does not write a status again that took effect without an answer",
    async () => {
      const t = world();
      t.github.routes.set(`POST ${base}/statuses/${head}`, (request) => {
        t.addStatus(head, request.body as { state: string; description: string });
        return networkError()(request);
      });
      await t.run();
      assert.equal(t.world.statuses.get(head)!.length, 2);
      assert.deepEqual(t.world.dispatched, ["test.yml"]);
    });

  /** A round whose failed run is read, up to the failure status write. */
  async function crashBeforeStatus(t: World) {
    await t.run();
    await failOnce(t);
    t.finish("failure");
    const key = `POST ${base}/statuses/${head}`;
    const write = t.github.routes.get(key)!;
    t.refuse(key);
    await assert.rejects(t.run());
    t.github.routes.set(key, write);
    await t.run();
    assert.equal(t.status()![0], "failure");
  }

  it("makes no second Issue after a crash before the failure status", async () => {
    const t = world();
    await crashBeforeStatus(t);
    assert.equal(t.world.issues.length, 1);
    assert.deepEqual(t.world.issues[0].comments, []);
  });

  it("makes no second comment after a crash before the failure status", async () => {
    const t = world();
    const open = t.addIssue({ number: 1, title, labels: [{ name: "request" }] });
    await crashBeforeStatus(t);
    assert.equal(open.comments.length, 1);
    assert.equal(t.world.issues.length, 1);
  });

  it("completes a request left without its Assignee and label", async () => {
    const t = world();
    await t.run();
    await failOnce(t);
    t.finish("failure");
    const half = t.addIssue({ number: 1, title, body: `${marker}\nfailed` });
    await t.run();
    assert.equal(t.world.issues.length, 1);
    assert.deepEqual(half.assignees.map((a) => a.login), ["acme"]);
    assert.deepEqual(half.labels, [{ name: "request" }]);
    assert.deepEqual(half.comments, []);
    assert.equal(t.status()![0], "failure");
  });
});

describe("a repository without a line to run", () => {
  for (const [name, config] of [
    ["traditional delivery", '{ "waitForCi": true, "verify": ' +
      '{ "test": { "workflow": "test.yml" } } }'],
    ["no verify", "{}"],
  ]) {
    it(`does nothing for ${name}`, async () => {
      const t = fakeLine(config);
      const logs: string[] = [];
      await runVerification(t.github.client, repo, noStage, (l) => void logs.push(l));
      assert.deepEqual(t.github.writes(), []);
      assert.match(logs[0], /^acme\/app: no verification round, as /);
    });
  }

  it("fails on an invalid .nibfin/settings.json", async () => {
    const t = fakeLine('{ "verify": 5 }');
    await assert.rejects(
      runVerification(t.github.client, repo, noStage, () => {}),
      { code: "CONFIG_INVALID" },
    );
    assert.deepEqual(t.github.writes(), []);
  });
});

describe("the answers GitHub may leave empty", () => {
  it("takes an unknown conclusion as a failure and tolerates empty fields",
    async () => {
      const t = world();
      t.addStatus(head, {
        state: "pending", description: null as unknown as string,
      });
      t.addIssue({
        number: 1,
        title,
        body: null as unknown as string,
        labels: ["other", { name: undefined }] as unknown as [],
      });
      await t.run();
      Object.assign(t.world.runs.at(-1)!, { status: "completed", conclusion: null });
      await t.run();
      Object.assign(t.world.runs.at(-1)!, { status: "completed", conclusion: null });
      t.github.routes.set(`GET ${base}/commits`, {
        data: [{ sha: head, commit: { committer: null } }],
      });
      await t.run();
      assert.match(t.world.issues[1].body, /The run concluded `unknown`/);
    });

  it("files the request without stage runs when they cannot be listed", async () => {
    const t = world(["test", "deploy"]);
    await t.run();
    t.finish();
    const key = `GET ${base}/commits/${head}/statuses`;
    const statuses = t.github.routes.get(key) as Handler;
    // The deploy dispatch is refused, and then the statuses fail for a while.
    let failures = 0;
    t.github.routes.set(`POST ${base}/actions/workflows/deploy.yml/dispatches`, () => {
      failures = 4;
      return failure(422);
    });
    t.github.routes.set(key, (request) =>
      failures-- > 0 ? failure(500) : statuses(request));
    await t.run();
    assert.match(t.world.issues[0].body, /Stage runs of this round:\n- None/);
    assert.equal(t.status()![0], "failure");
  });
});

describe("what a request does without some facts", () => {
  it("names a run by its id when nothing gives its page", async () => {
    const t = world();
    t.addStatus(head, { state: "pending", description: "test test.yml: run 5" });
    await t.run();
    assert.match(t.world.issues[0].body, /- `test`: run 5 ran on an unread commit/);
  });

  it("lists several Issues in order and assigns nobody when the range is unread",
    async () => {
      const t = world();
      t.world.pulls.push(
        { number: 12, ref: "nibfin/issue-8", mergeSha: head },
        { number: 11, ref: "nibfin/issue-7", mergeSha: commit("b") },
      );
      await failedRound(t);
      assert.match(t.world.issues[0].body, /range:\n- #7\n- #8$/);
      const unread = world();
      unread.world.owner = { login: "acme", type: "Organization" };
      await unread.run();
      await failOnce(unread);
      unread.finish("failure");
      failClosedPulls(unread);
      await unread.run();
      assert.deepEqual(unread.world.issues[0].assignees, []);
    });

  it("adopts the lower id of two runs created together", async () => {
    const t = world();
    t.addStatus(head, {
      state: "pending", description: "test test.yml: dispatching",
    });
    const first = t.addRun("test.yml");
    const second = t.addRun("test.yml");
    second.created_at = first.created_at;
    t.world.runs.reverse();
    await t.run();
    assert.deepEqual(t.status(), ["pending", `test test.yml: run ${first.id}`]);
  });
});

const next = commit("d");
const superseded = (stage: string, by = next) =>
  `${stage} ${stage}.yml: superseded by ${by.slice(0, 7)}`;
const merge = (t: World, sha = next) => void t.world.commits.unshift(sha);

/** Every state written on `sha`, oldest first. */
const states = (t: World, sha = head) =>
  (t.world.statuses.get(sha) ?? []).map((status) => status.state).reverse();

/** A round on the head whose stages before `stage` passed and whose run is running. */
async function roundAt(stage: string, stages = ["test", "deploy", "e2e"]) {
  const t = world(stages);
  await t.run();
  for (let passed = 0; passed < stages.indexOf(stage); passed += 1) {
    t.finish();
    await t.run();
  }
  return { ...t, old: runId(t) };
}

/** The head's round runs its first stage and nothing was reported as failed. */
function assertRestarted(t: World, sha = next) {
  assert.equal(t.world.runs.at(-1)!.file, "test.yml");
  assert.deepEqual(t.status(sha), ["pending", `test test.yml: run ${runId(t)}`]);
  assert.deepEqual(t.world.issues, []);
  assert.ok(!states(t).includes("failure"));
}

describe("a merge during a round", () => {
  for (const stage of ["test", "e2e"]) {
    it(`cancels the running ${stage} and starts on the new head`, async () => {
      const t = await roundAt(stage);
      const page = t.world.runs.at(-1)!.html_url;
      merge(t);
      await t.run();
      assert.deepEqual(t.world.cancelled, [t.old]);
      assert.deepEqual(t.status(head), ["pending", superseded(stage)]);
      assert.equal(t.world.statuses.get(head)![0].target_url, page);
      assertRestarted(t);
      // The superseded status is written before the cancel.
      const writes = t.github.writes().map((c) => c.path);
      assert.ok(writes.lastIndexOf(`${base}/statuses/${head}`) <
        writes.indexOf(`${base}/actions/runs/${t.old}/cancel`));
      // The cancelled run's completed event continues the new round only.
      const count = t.github.writes().length;
      await t.run();
      assert.equal(t.github.writes().length, count);
    });
  }

  it("starts no run for the old commit while its stage was dispatching", async () => {
    const t = world();
    t.addStatus(head, {
      state: "pending", description: "test test.yml: dispatching",
    });
    merge(t);
    await t.run();
    assert.deepEqual(t.world.dispatched, ["test.yml"]);
    assert.equal(t.world.runs[0].head_sha, next);
    assert.deepEqual(t.status(head), ["pending", superseded("test")]);
    assert.deepEqual(t.world.cancelled, []);
    assertRestarted(t);
  });

  it("records and cancels a run dispatched but not yet recorded", async () => {
    const t = world();
    t.addStatus(head, {
      state: "pending", description: "test test.yml: dispatching",
    });
    const old = t.addRun("test.yml", head);
    merge(t);
    await t.run();
    assert.deepEqual(t.world.cancelled, [old.id]);
    assert.deepEqual(
      t.world.statuses.get(head)!.map((s) => s.description).slice(0, 2),
      [superseded("test"), `test test.yml: run ${old.id}`]);
    assertRestarted(t);
  });

  it("supersedes a round whose status it does not understand", async () => {
    for (const description of ["who knows", "e2e e2e.yml: run 5"]) {
      const t = world();
      if (description !== "who knows") {
        const old = t.addRun("e2e.yml", head);
        t.addStatus(head, {
          state: "pending", description: `e2e e2e.yml: run ${old.id}`,
        });
      } else {
        t.addStatus(head, { state: "pending", description });
      }
      merge(t);
      await t.run();
      assert.match(t.status(head)![1], /: superseded by ddddddd$/);
      assert.equal(t.world.cancelled.length, description === "who knows" ? 0 : 1);
      assertRestarted(t);
    }
  });

  it("does not start the next stage after one that passed", async () => {
    const t = await roundAt("test");
    t.finish();
    merge(t);
    await t.run();
    assert.deepEqual(t.world.dispatched, ["test.yml", "test.yml"]);
    assert.deepEqual(t.status(head), ["pending", superseded("test")]);
    assert.deepEqual(t.world.cancelled, []);
    assertRestarted(t);
  });

  it("lets a deployment finish, then starts on the head without e2e", async () => {
    const t = await roundAt("deploy");
    merge(t);
    const count = t.github.writes().length;
    await t.run();
    assert.equal(t.github.writes().length, count);
    assert.match(t.logs.at(-1)!, /^deploy: run \d+ finishes before/);
    t.finish();
    await t.run();
    assert.deepEqual(t.world.cancelled, []);
    assert.deepEqual(t.world.dispatched, ["test.yml", "deploy.yml", "test.yml"]);
    assert.deepEqual(t.status(head), ["pending", superseded("deploy")]);
    assertRestarted(t);
  });

  it("waits for a deployment whose run is found only now", async () => {
    const t = world(["deploy"]);
    t.addStatus(head, {
      state: "pending", description: "deploy deploy.yml: dispatching",
    });
    const old = t.addRun("deploy.yml", head);
    merge(t);
    await t.run();
    assert.deepEqual(t.status(head),
      ["pending", `deploy deploy.yml: run ${old.id}`]);
    assert.deepEqual([t.world.dispatched, t.world.cancelled], [[], []]);
  });

  it("waits for a running deployment the line no longer declares", async () => {
    const t = world();
    const old = t.addRun("deploy.yml", head);
    t.addStatus(head, {
      state: "pending", description: `deploy deploy.yml: run ${old.id}`,
    });
    merge(t);
    await t.run();
    assert.deepEqual(t.github.writes(), []);
  });

  it("verifies the target when a last deployment passes, then goes on", async () => {
    const t = await roundAt("deploy", ["test", "deploy"]);
    merge(t);
    t.finish();
    await t.run();
    assert.deepEqual(t.status(head), ["success", "verified: test, deploy"]);
    assertRestarted(t);
  });

  for (const stage of ["test", "deploy"]) {
    it(`still fails the round when ${stage} failed twice, then goes on`, async () => {
      const t = await roundAt(stage);
      await failOnce(t);
      t.finish("failure");
      merge(t);
      await t.run();
      assert.deepEqual(t.status(head), ["failure", `${stage} ${stage}.yml failed`]);
      assert.equal(t.world.issues.length, 1);
      assert.ok(t.world.issues[0].body.startsWith(`${marker}\n`));
      assert.deepEqual(t.world.cancelled, []);
      assert.deepEqual(t.status(next),
        ["pending", `test test.yml: run ${runId(t)}`]);
    });
  }

  for (const stage of ["test", "e2e"]) {
    it(`does not rerun a ${stage} that failed only once`, async () => {
      const t = await roundAt(stage);
      t.finish("failure");
      merge(t);
      await t.run();
      assert.deepEqual(t.status(head), ["pending", superseded(stage)]);
      assert.equal(t.world.runs.find((run) => run.id === t.old)!.run_attempt, 1);
      assertRestarted(t);
    });
  }

  it("reruns a deployment that failed behind the head, without e2e", async () => {
    const t = await roundAt("deploy");
    t.finish("failure");
    merge(t);
    await t.run();
    assert.deepEqual(t.status(head),
      ["pending", `deploy deploy.yml (rerun): run ${t.old}`]);
    assert.equal(t.status(next), undefined);
    t.finish();
    await t.run();
    assert.deepEqual(t.status(head), ["pending", superseded("deploy")]);
    assert.ok(!t.world.dispatched.includes("e2e.yml"));
    assertRestarted(t);
  });

  it("leaves an unreadable first test behind the head as superseded", async () => {
    const t = await roundAt("test");
    t.github.routes.set(`GET ${base}/actions/runs/${t.old}`, failure(500));
    merge(t);
    await t.run();
    assert.deepEqual(t.status(head), ["pending", superseded("test")]);
    assertRestarted(t);
  });

  it("starts nothing when the superseded status is refused", async () => {
    const t = await roundAt("test");
    merge(t);
    t.refuse(`POST ${base}/statuses/${head}`);
    await assert.rejects(t.run(), { code: "GITHUB_WRITE_REJECTED" });
    assert.deepEqual([t.world.cancelled, t.world.issues], [[], []]);
    assert.equal(t.status(next), undefined);
  });

  it("ends up with one round on the latest head after two pushes", async () => {
    const t = await roundAt("test");
    merge(t);
    merge(t, commit("e"));
    await t.run();
    assert.equal(t.status(next), undefined);
    assertRestarted(t, commit("e"));
    // And again for a push right after that pass.
    const second = runId(t);
    merge(t, commit("f"));
    await t.run();
    assert.deepEqual(t.world.cancelled, [t.old, second]);
    assert.deepEqual(t.status(commit("e")),
      ["pending", superseded("test", commit("f"))]);
    assertRestarted(t, commit("f"));
    await t.run();
    assert.equal(t.world.dispatched.length, 3);
  });
});

describe("a redone interruption", () => {
  /** A round left as superseded by a pass that stopped right after that write. */
  async function recorded(stage: string) {
    const t = await roundAt(stage);
    t.addStatus(head, { state: "pending", description: superseded(stage) });
    merge(t);
    return t;
  }

  it("cancels the run that is still going and starts on the head", async () => {
    const t = await recorded("e2e");
    await t.run();
    assert.deepEqual(t.world.cancelled, [t.old]);
    assertRestarted(t);
  });

  it("neither cancels nor reports a run that already ended cancelled", async () => {
    const t = await recorded("test");
    t.finish("cancelled");
    await t.run();
    assert.deepEqual(t.world.cancelled, []);
    assertRestarted(t);
  });

  it("never cancels a deployment", async () => {
    const t = await recorded("deploy");
    await t.run();
    assert.deepEqual(t.world.cancelled, []);
    assertRestarted(t);
  });

  it("starts on the head when no run was recorded", async () => {
    const t = world();
    t.addStatus(head, { state: "pending", description: superseded("test") });
    merge(t);
    await t.run();
    assertRestarted(t);
  });

  it("starts on the head when GitHub refuses the cancel", async () => {
    const t = await roundAt("test");
    t.refuse(`POST ${base}/actions/runs/${t.old}/cancel`);
    merge(t);
    await t.run();
    assert.ok(t.logs.some((l) =>
      l.startsWith(`Run ${t.old} was not cancelled: GITHUB_WRITE_REJECTED`)));
    assertRestarted(t);
  });

  it("takes a refused cancel of a run that just completed as done", async () => {
    const t = await roundAt("test");
    t.github.routes.set(`POST ${base}/actions/runs/${t.old}/cancel`, () => {
      t.world.runs[0].status = "completed";
      return failure(409);
    });
    merge(t);
    await t.run();
    assert.ok(!t.logs.some((l) => l.includes("was not cancelled")));
    assertRestarted(t);
  });

  it("finds a finished round behind the head and starts on it", async () => {
    const t = world();
    await t.run();
    t.finish("failure");
    await t.run();
    merge(t);
    await t.run();
    assert.equal(t.status(next)![0], "pending");
  });
});
