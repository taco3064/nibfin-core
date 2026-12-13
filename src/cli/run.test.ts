import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { makeTempDir } from "../agent/fake-cli.test.ts";
import { failure, fakeToken } from "../github/fake-github.test.ts";
import { type ActingClient, GitHubError } from "../github/index.ts";
import {
  agentResult,
  fakeDeps,
  fakeIssue,
  type FakeIssues,
  fakeIssues,
  jobContext,
  makeCommittedWorkspace,
} from "../stages/fake-job.test.ts";
import {
  fakeHost,
  fakeTokens,
  jobId,
  workerEnv,
  workerRoute,
} from "../stages/fake-worker.test.ts";
import type { HostAnswer } from "../stages/host-socket.ts";
import {
  type FinishContext,
  type JobContext,
  runShapeStage,
  StageError,
} from "../stages/index.ts";
import { capture } from "./fake-io.test.ts";
import { defaultRunDeps, type RunDeps, usage } from "./run.ts";
import { readVersion } from "./version.ts";

describe("run", () => {
  it("prints the version for --version", async () => {
    assert.deepEqual(await capture(["--version"]), {
      code: 0,
      stdout: `${readVersion()}\n`,
      stderr: "",
    });
  });

  it("prints usage to stdout for --help", async () => {
    assert.deepEqual(await capture(["--help"]), { code: 0, stdout: usage, stderr: "" });
    // The test provider is not offered to users.
    assert.doesNotMatch(usage, /scripted/i);
  });

  for (const args of [[], ["--unknown"], ["run"], ["--version", "--help"]]) {
    it(`prints usage to stderr and fails for ${JSON.stringify(args)}`, async () => {
      assert.deepEqual(await capture(args), { code: 1, stdout: "", stderr: usage });
    });
  }
});

describe("run --stage", () => {
  const env: NodeJS.ProcessEnv = {
    NIBFIN_GITHUB_TOKEN: fakeToken,
    NIBFIN_AGENT_HOME: "/login/claude",
    NIBFIN_WORKSPACE: "/nibfin-test-workspace",
    NIBFIN_TOOL_CACHE: "/cache",
  };
  const queued: HostAnswer = { status: 202, body: { state: "queued", id: "j-1" } };
  const refused: HostAnswer = { status: 403, body: { code: "HOST_WAKE_OUT_OF_SCOPE" } };
  const args = ["--repo", "acme/app", "--issue", "1", "--provider", "claude"];

  function stageDeps(
    outcome: (context: JobContext) => Promise<number>,
    issues: FakeIssues = fakeIssues(fakeIssue({ labels: ["scope", "pause"] })),
  ) {
    const seen: { token?: string; context?: JobContext | FinishContext } = {};
    const client = issues.github.client;
    /** What the job socket answers; a test may replace it. */
    const socket = { answer: (): HostAnswer => queued };
    const host = fakeHost(() => socket.answer());
    // The stage gets the client that guards the Job's Issue.
    const guards = (given: ActingClient) => {
      assert.equal(given.actor, client.actor);
      assert.notEqual(given.issueGuard, undefined);
    };
    const stage = (context: JobContext, given: ActingClient) => {
      guards(given);
      seen.context = context;
      return outcome(context);
    };
    const finish = (context: FinishContext, given: ActingClient) => {
      guards(given);
      seen.context = context;
      return Promise.resolve(0);
    };
    const deps: RunDeps = {
      env,
      connectJob: (_route, token) => {
        seen.token = token;
        return Promise.resolve({ client, tokens: fakeTokens(token) });
      },
      post: host.post,
      stages: {
        scope: stage,
        shape: stage,
        deliver: stage,
        review: stage,
        repair: stage,
        finish,
      },
    };
    return { deps, seen, issues, host, socket };
  }

  /** `nibfin run --stage <stage>` as that stage's job; `t.deps.env` adds to it. */
  function runAs(
    t: ReturnType<typeof stageDeps>,
    stage: string,
    options: readonly string[] = args,
  ) {
    const deps = { ...t.deps, env: { ...workerEnv({ stage }), ...t.deps.env } };
    return capture(["run", "--stage", stage, ...options], deps);
  }

  function atShapeFor(outcome: (context: JobContext) => Promise<number>) {
    return stageDeps(outcome, fakeIssues(fakeIssue({ labels: ["scope"] })));
  }

  async function withNextFile(next: unknown) {
    const dir = await makeTempDir("cli-next-");
    const nextFile = join(dir, "next.json");
    writeFileSync(nextFile, JSON.stringify(next));
    return nextFile;
  }

  it("runs the Shape stage with the Job context", async () => {
    const t = stageDeps(() => Promise.resolve(0));
    const result = await runAs(t, "shape");
    assert.deepEqual(result, {
      code: 0,
      stdout: "NIBFIN_NEXT_FILE is not set; nothing is dispatched\n",
      stderr: "",
    });
    assert.equal(t.seen.token, fakeToken);
    assert.deepEqual(t.seen.context?.repo, { owner: "acme", repo: "app" });
    assert.equal(t.seen.context?.issue, 1);
  });

  it("runs the Scope stage with the Job context", async () => {
    const t = stageDeps(() => Promise.resolve(0));
    assert.equal((await runAs(t, "scope")).code, 0);
    assert.equal(t.seen.context?.issue, 1);
    const withReason = await runAs(t, "scope", [...args, "--reason", "review"]);
    assert.equal(withReason.code, 1);
    assert.match(withReason.stderr, /--reason is only valid with --stage deliver/);
  });

  it("runs the Deliver stage with its reason", async () => {
    const t = stageDeps(() => Promise.resolve(0));
    const deliver = [...args, "--reason", "cd-failure"];
    assert.equal((await runAs(t, "deliver", deliver)).code, 0);
    assert.equal((t.seen.context as JobContext | undefined)?.reason, "cd-failure");
  });

  it("runs the review stage", async () => {
    const t = stageDeps(() => Promise.resolve(0));
    assert.equal((await runAs(t, "review")).code, 0);
    assert.equal(t.seen.context?.issue, 1);
    const withReason = await runAs(t, "review", [...args, "--reason", "review"]);
    assert.equal(withReason.code, 1);
    assert.match(withReason.stderr, /--reason is only valid with --stage deliver/);
  });

  it("runs the repair stage without the post-stage route (#778)", async () => {
    const t = atShapeFor(() => Promise.resolve(0));
    const nextFile = await withNextFile({
      stage: "shape",
      reason: null,
      wake: [],
      progressed: true,
    });
    t.deps.env = { ...env, NIBFIN_NEXT_FILE: nextFile };
    const result = await runAs(t, "repair");
    assert.equal(result.code, 0);
    assert.equal(t.seen.context?.issue, 1);
    assert.deepEqual(t.host.wakes, []);
  });

  it("names the repair stage on the pending comment when it fails (R4.50)", async () => {
    const error = new StageError("STAGE_RESULT_INVALID", "bad result");
    const t = stageDeps(() => Promise.reject(error));
    const result = await runAs(t, "repair");
    assert.equal(result.code, 1);
    const [comment] = t.issues.marked("pending");
    assert.match(
      comment.body,
      /- Code: `STAGE_RESULT_INVALID`\n- Run: .*\n- Stage: `repair`\n/,
    );
    const shape = stageDeps(() => Promise.reject(error));
    await runAs(shape, "shape");
    assert.doesNotMatch(shape.issues.marked("pending")[0].body, /- Stage:/);
  });

  it("reports a failure after an OOM kill as the memory budget (R6.35)", async () => {
    const error = new StageError("STAGE_RESULT_INVALID", "bad result");
    const t = stageDeps(() => Promise.reject(error));
    t.deps.oomKills = () => Promise.resolve(2);
    const result = await runAs(t, "shape");
    assert.equal(result.code, 137);
    const [comment] = t.issues.marked("pending");
    assert.match(comment.body, /- Code: `JOB_MEMORY_EXHAUSTED`/);
    assert.match(comment.body, /STAGE_RESULT_INVALID: bad result/);
    assert.doesNotMatch(comment.body, /This looks temporary/);
    // The Issue has the cause, so the Job log does not repeat it.
    assert.doesNotMatch(result.stderr, /JOB_MEMORY_EXHAUSTED/);
  });

  it("exits 137 after an OOM kill before it could connect", async () => {
    const t = stageDeps(() => Promise.resolve(0));
    t.deps.oomKills = () => Promise.resolve(1);
    t.deps.connectJob = () => Promise.reject(new Error("no token"));
    const result = await runAs(t, "shape");
    assert.equal(result.code, 137);
    assert.match(result.stderr, /JOB_MEMORY_EXHAUSTED: .*The command exited 1\./);
    assert.deepEqual(t.issues.marked("pending"), []);
  });

  it("runs the finish stage without the agent fields", async () => {
    const t = stageDeps(() => Promise.resolve(0));
    const finish = ["--repo", "acme/app", "--issue", "1"];
    t.deps.env = { NIBFIN_GITHUB_TOKEN: fakeToken };
    assert.equal((await runAs(t, "finish", finish)).code, 0);
    const { tokens, ...context } = t.seen.context!;
    assert.deepEqual(context, {
      repo: { owner: "acme", repo: "app" },
      issue: 1,
      token: fakeToken,
      route: workerRoute({ stage: "finish" }),
    });
    assert.equal(await tokens.current(), fakeToken);
    const withProvider = await runAs(t, "finish", [...finish, "--provider", "claude"]);
    assert.equal(withProvider.code, 1);
    assert.match(withProvider.stderr, /--provider is not valid with --stage finish/);
  });

  it("uses the Scope, Shape, Deliver, review, repair and finish stages", async () => {
    assert.deepEqual(Object.keys(defaultRunDeps.stages), [
      "scope",
      "shape",
      "deliver",
      "review",
      "repair",
      "finish",
    ]);
    const issues = fakeIssues(fakeIssue({ state: "closed" }));
    const lines: string[] = [];
    const write = process.stdout.write.bind(process.stdout);
    // Only text lines are the stages' output; the test runner's own reports pass.
    process.stdout.write = (text: string | Uint8Array, ...rest: never[]) => {
      if (typeof text !== "string") {
        return write(text, ...rest);
      }
      lines.push(text);
      return true;
    };
    try {
      const context = jobContext("/nibfin-test-workspace");
      const { client } = issues.github;
      assert.equal(await defaultRunDeps.stages.scope(context, client), 0);
      assert.equal(await defaultRunDeps.stages.deliver(context, client), 0);
      assert.equal(await defaultRunDeps.stages.review(context, client), 0);
      assert.equal(await defaultRunDeps.stages.repair(context, client), 0);
      const { repo, issue, token, route, tokens } = context;
      const finish = { repo, issue, token, route, tokens };
      assert.equal(await defaultRunDeps.stages.finish(finish, client), 0);
    } finally {
      process.stdout.write = write;
    }
    assert.deepEqual(lines, [
      "acme/app#1 is not at the scope stage: ineligible (closed)\n",
      "acme/app#1 is not at the deliver stage: ineligible (closed) (no reason)\n",
      "acme/app#1 is not at the review stage: ineligible (closed)\n",
      "acme/app#1: no repair agent record covers the current stop; nothing to do\n",
      "acme/app#1 is not at the review stage: ineligible (closed)\n",
    ]);
  });

  for (const stage of [[], ["--stage"], ["--stage", "accept"], ["--stage", "toString"]]) {
    it(`prints usage for ${JSON.stringify(stage)}`, async () => {
      const t = stageDeps(() => Promise.resolve(0));
      const result = await capture(["run", ...stage, ...args], t.deps);
      assert.deepEqual(result, { code: 1, stdout: "", stderr: usage });
      assert.deepEqual(t.seen, {});
    });
  }

  it("names an invalid context field without its value", async () => {
    const t = stageDeps(() => Promise.resolve(0));
    t.deps.env = { ...env, NIBFIN_NEXT_FILE: "secret.json" };
    const result = await runAs(t, "shape");
    assert.equal(result.code, 1);
    assert.equal(
      result.stderr,
      "nibfin: STAGE_INPUT_INVALID: NIBFIN_NEXT_FILE must be an absolute path\n",
    );
    assert.deepEqual(t.issues.github.writes(), []);
  });

  for (const stage of ["shape", "finish"]) {
    it(`needs the job to run the ${stage} stage, before any GitHub call`, async () => {
      const t = stageDeps(() => Promise.resolve(0));
      const options = stage === "finish" ? args.slice(0, 4) : args;
      const result = await capture(["run", "--stage", stage, ...options], t.deps);
      assert.deepEqual(result, {
        code: 1,
        stdout: "",
        stderr: "nibfin: STAGE_INPUT_INVALID: NIBFIN_JOB is missing\n",
      });
      assert.equal(t.seen.token, undefined);
      assert.deepEqual(t.issues.github.calls, []);
    });
  }

  it("fails without pending when the job cannot connect", async () => {
    const t = stageDeps(() => Promise.resolve(0));
    t.deps.connectJob = () =>
      Promise.reject(new GitHubError("GITHUB_READ_FAILED", "read user", new Error()));
    const result = await runAs(t, "shape");
    assert.equal(result.code, 1);
    assert.match(result.stderr, /^nibfin: GITHUB_READ_FAILED: read user/);
    assert.deepEqual(t.issues.github.writes(), []);
  });

  for (const [name, error, expected] of [
    [
      "a stage error",
      new StageError("STAGE_BLOCKED", "Shape Validator returned blocked"),
      "nibfin: STAGE_BLOCKED: Shape Validator returned blocked\n",
    ],
    [
      "a GitHub error",
      new GitHubError("GITHUB_READ_FAILED", "read acme/app#1", new Error(fakeToken)),
      "nibfin: GITHUB_READ_FAILED: read acme/app#1: read failed (no response)\n",
    ],
    ["an uncoded error", new Error("boom"), "nibfin: boom\n"],
    ["a thrown value", "odd", "nibfin: odd\n"],
  ] as const) {
    it(`prints ${name} without the token, adds pending and fails`, async () => {
      // A stage may fail with any value; the CLI must still print it.
      // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
      const t = stageDeps(() => Promise.reject(error));
      const result = await runAs(t, "shape");
      assert.deepEqual(result, {
        code: 1,
        stdout: "Added pending to acme/app#1\n",
        stderr: expected,
      });
      assert.ok(!result.stderr.includes(fakeToken));
      assert.ok(t.issues.main.labels.includes("pending"));
      const [comment] = t.issues.marked("pending");
      assert.ok(!comment.body.includes(fakeToken));
      assert.match(comment.body, new RegExp(`- Run: job ${jobId}`));
    });
  }

  it("reports a pending write that fails too", async () => {
    const t = stageDeps(() => {
      t.issues.github.routes.set("GET /repos/acme/app/issues/1/comments", failure(500));
      return Promise.reject(new Error("boom"));
    });
    const result = await runAs(t, "shape");
    assert.equal(result.code, 1);
    assert.match(result.stderr, /^nibfin: boom\nnibfin: could not add pending: /);
  });

  it("reports a Shape run that fails after pending was added during it", async () => {
    const t = atShape();
    const fake = fakeDeps([
      agentResult({ outcome: "ready", shape: "Plan" }),
      () => {
        t.issues.main.labels.push("pending");
        return agentResult({ outcome: "blocked", reason: "Needs Scope." });
      },
    ]);
    t.deps.stages = {
      ...t.deps.stages,
      shape: (context, client) => runShapeStage(context, client, fake.deps),
    };
    const workspace = await makeCommittedWorkspace("run-shape-");
    const nextFile = join(await makeTempDir("cli-next-"), "next.json");
    t.deps.env = { ...env, NIBFIN_WORKSPACE: workspace, NIBFIN_NEXT_FILE: nextFile };
    const result = await runAs(t, "shape");
    assert.equal(result.code, 1);
    assert.match(result.stderr, /^nibfin: STAGE_BLOCKED: /);
    assert.equal(t.issues.marked("shape-blocked").length, 1);
    const [comment] = t.issues.marked("pending");
    assert.match(comment.body, /- Code: `STAGE_BLOCKED`/);
    assert.ok(t.issues.main.labels.includes("pending"));
    assert.deepEqual(t.host.wakes, []);
  });

  it("returns a non-zero stage exit code without dispatching", async () => {
    const t = stageDeps(() => Promise.resolve(3));
    assert.equal((await runAs(t, "shape")).code, 3);
    assert.deepEqual(t.host.wakes, []);
  });

  function atShape() {
    return atShapeFor(() => Promise.resolve(0));
  }

  it("continues the Issue after a stage from the next-action file", async () => {
    const t = atShape();
    const nextFile = await withNextFile({
      stage: null,
      reason: null,
      wake: [{ repo: "acme/lib", issue: 2 }],
      progressed: true,
    });
    t.deps.env = { ...env, NIBFIN_NEXT_FILE: nextFile };
    const result = await runAs(t, "shape");
    assert.equal(result.code, 0);
    assert.deepEqual(t.host.wakes, [
      { repo: "acme/lib", issue: 2, stage: "route" },
      {
        repo: "acme/app",
        issue: 1,
        stage: "shape",
        assignee: 5,
        title: "Add the widget",
      },
    ]);
    assert.match(result.stdout, /Sent acme\/lib#2 · route to the Worker/);
    assert.match(result.stdout, /Sent acme\/app#1 · shape to the Worker/);
  });

  it("adds pending when the stage made no progress", async () => {
    const t = atShape();
    const nextFile = await withNextFile({ stage: null, reason: null, progressed: false });
    t.deps.env = { ...env, NIBFIN_NEXT_FILE: nextFile };
    const result = await runAs(t, "shape");
    assert.equal(result.code, 1);
    assert.match(result.stderr, /^nibfin: STAGE_NO_PROGRESS: /);
    assert.ok(t.issues.main.labels.includes("pending"));
    assert.deepEqual(t.host.wakes, []);
  });

  it("adds pending when a dispatch fails", async () => {
    const t = atShape();
    t.socket.answer = () => refused;
    const nextFile = await withNextFile({ stage: null, reason: null, progressed: true });
    t.deps.env = { ...env, NIBFIN_NEXT_FILE: nextFile };
    const result = await runAs(t, "shape");
    assert.equal(result.code, 1);
    assert.match(result.stderr, /^nibfin: HOST_WAKE_OUT_OF_SCOPE: /);
    assert.ok(t.issues.main.labels.includes("pending"));
  });

  it("never re-routes a request after the Scope stage", async () => {
    const t = stageDeps(
      () => Promise.resolve(0),
      fakeIssues(fakeIssue({ labels: ["request"] })),
    );
    const nextFile = await withNextFile({ stage: null, reason: null, progressed: false });
    t.deps.env = { ...env, NIBFIN_NEXT_FILE: nextFile };
    const result = await runAs(t, "scope");
    assert.deepEqual(result, {
      code: 0,
      stdout: "acme/app#1: a Scope run never re-routes its own request\n",
      stderr: "",
    });
    assert.ok(!t.issues.main.labels.includes("pending"));
    assert.deepEqual(t.host.wakes, []);
  });
});
