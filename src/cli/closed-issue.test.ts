// A Job whose Issue someone else closes while it runs: `nibfin run` and `route` write
// nothing more to it and leave `ISSUE_CLOSED` as the cause (Proposal R4.64).
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { makeTempDir } from "../agent/fake-cli.test.ts";
import { type FakeGitHub, fakeToken, type Handler } from "../github/fake-github.test.ts";
import { branch } from "../stages/fake-delivery.test.ts";
import { commitFile } from "../stages/fake-git.test.ts";
import {
  agentResult,
  type AgentStep,
  fakeDeps,
  fakeIssue,
  type FakeIssue,
  fakeIssues,
  makeCommittedWorkspace,
} from "../stages/fake-job.test.ts";
import { mergePull, reviewWorld } from "../stages/fake-review.test.ts";
import { fakeHost, fakeTokens, workerEnv } from "../stages/fake-worker.test.ts";
import {
  PersonAskedError,
  runDeliverStage,
  runFinishStage,
  runReviewStage,
  runShapeStage,
  StageError,
} from "../stages/index.ts";
import { capture } from "./fake-io.test.ts";
import type { RunDeps } from "./run.ts";

const unused = () => Promise.reject(new Error("not this stage"));

/** Runs the job command of `stage` on `github` and reads the cause it left. */
async function job(
  stage: string,
  github: FakeGitHub,
  stages: Partial<RunDeps["stages"]> = {},
  env: NodeJS.ProcessEnv = {},
) {
  const file = join(await makeTempDir("closed-"), "result.json");
  const deps: RunDeps = {
    env: {
      ...workerEnv({ stage }),
      NIBFIN_GITHUB_TOKEN: fakeToken,
      NIBFIN_AGENT_HOME: "/login/claude",
      NIBFIN_TOOL_CACHE: "/cache",
      NIBFIN_RESULT_FILE: file,
      ...env,
    },
    connectJob: () =>
      Promise.resolve({ client: github.client, tokens: fakeTokens(fakeToken) }),
    post: fakeHost(() => ({ status: 202, body: { state: "queued", id: "j" } })).post,
    stages: {
      scope: unused,
      shape: unused,
      deliver: unused,
      review: unused,
      repair: unused,
      finish: unused,
      ...stages,
    },
  };
  const subject = ["--repo", "acme/app", "--issue", "1"];
  const provider = stage === "finish" ? [] : ["--provider", "claude"];
  const args = stage === "route"
    ? ["route", ...subject]
    : ["run", "--stage", stage, ...subject, ...provider];
  const result = await capture(args, deps);
  const cause = await readFile(file, "utf8").then(
    (text) => (JSON.parse(text) as { code: string }).code,
    () => undefined,
  );
  return { ...result, cause };
}

/** The write requests sent to `github`, the token usage comment's included. */
const sent = (github: FakeGitHub) =>
  github.calls.filter((call) => call.method !== "GET" && call.path !== "/graphql")
    .length;

/** Closes the Issue as someone else does, and remembers what was sent by then. */
function closer(github: () => FakeGitHub, issue: () => FakeIssue) {
  let before = 0;
  return {
    close() {
      before = sent(github());
      issue().state = "closed";
    },
    assertSilent() {
      assert.equal(sent(github()), before);
    },
  };
}

/** The Worker consent check reads the owner id from the repository. */
function withOwner(github: FakeGitHub, settings: object): void {
  github.routes.set("GET /repos/acme/app", { data: { ...settings, owner: { id: 5 } } });
}

/** Makes `key` close the Issue before it answers. */
function closeOn(github: FakeGitHub, key: string, close: () => void): void {
  const route = github.routes.get(key);
  const handler: Handler = async (request) => {
    close();
    github.routes.set(key, route!);
    return typeof route === "function" ? route(request) : route!;
  };
  github.routes.set(key, handler);
}

function assertClosed(result: Awaited<ReturnType<typeof job>>) {
  assert.equal(result.code, 1);
  assert.equal(result.cause, "ISSUE_CLOSED");
  assert.match(result.stderr, /ISSUE_CLOSED: acme\/app#1 was closed/);
}

describe("an Issue closed during a shape Job", () => {
  async function shape(steps: (close: () => void) => AgentStep[]) {
    const workspace = await makeCommittedWorkspace("closed-shape-");
    const issues = fakeIssues(fakeIssue());
    const closing = closer(() => issues.github, () => issues.main);
    const fake = fakeDeps(steps(() => closing.close()));
    const run = () =>
      job("shape", issues.github, {
        shape: (context, client) => runShapeStage(context, client, fake.deps),
      }, { NIBFIN_WORKSPACE: workspace });
    return { issues, closing, run };
  }
  const ready = agentResult({ outcome: "ready", shape: "## Plan" });

  it("keeps the blocked reason in the log and adds nothing", async () => {
    const blocked = agentResult({ outcome: "blocked", reason: "the Issue is closed" });
    const t = await shape((close) => [ready, () => (close(), blocked)]);
    const result = await t.run();
    assertClosed(result);
    assert.match(result.stderr,
      /STAGE_BLOCKED: Shape Validator returned blocked:\nthe Issue is closed/);
    t.closing.assertSilent();
    assert.ok(!t.issues.main.labels.includes("pending"));
    assert.deepEqual(t.issues.marked("shape-blocked"), []);
  });

  it("keeps the failed run's error in the log", async () => {
    const t = await shape((close) => [
      () => {
        close();
        throw new Error("the agent broke");
      },
    ]);
    const result = await t.run();
    // The failed run reports no usage, so the pending comment is what meets the close.
    assertClosed(result);
    assert.match(result.stderr, /the agent broke/);
    t.closing.assertSilent();
  });

  it("keeps its result when every write was done before the close", async () => {
    const approved = agentResult({ outcome: "approved" });
    const t = await shape(() => [ready, approved]);
    closeOn(t.issues.github, "POST /repos/acme/app/issues/1/labels",
      () => (t.issues.main.state = "closed"));
    const result = await t.run();
    assert.equal(result.code, 0);
    assert.equal(result.cause, undefined);
    assert.equal(t.issues.main.state, "closed");
  });
});

describe("an Issue closed during a delivery Job", () => {
  it("pushes nothing and opens no pull request", async () => {
    const world = await reviewWorld();
    withOwner(world.issues.github, world.settings);
    world.pulls.length = 0;
    const head = world.fixture.remoteHead(branch);
    const closing = closer(() => world.issues.github, () => world.issues.main);
    const fake = fakeDeps([
      () => {
        closing.close();
        commitFile(world.fixture.workspace, "a.txt", "a\n", "feat: add a");
        return agentResult({ outcome: "done" });
      },
    ]);
    const result = await job("deliver", world.issues.github, {
      deliver: (context, client) =>
        runDeliverStage(context, client, { ...world.deps, ...fake.deps }),
    }, { NIBFIN_WORKSPACE: world.fixture.workspace });
    assertClosed(result);
    closing.assertSilent();
    assert.equal(world.fixture.remoteHead(branch), head);
    assert.deepEqual(world.pulls, []);
  });

  it("neither comments nor merges after a review", async () => {
    const holder: { head?: string } = {};
    const closing = closer(() => world.issues.github, () => world.issues.main);
    const world = await reviewWorld({
      steps: [
        () => {
          closing.close();
          return agentResult({ reviewedHead: holder.head, outcome: "pass" });
        },
      ],
    });
    holder.head = world.head;
    withOwner(world.issues.github, world.settings);
    const result = await job("review", world.issues.github, {
      review: (context, client) => runReviewStage(context, client, world.reviewDeps),
    }, { NIBFIN_WORKSPACE: world.fixture.workspace });
    assertClosed(result);
    closing.assertSilent();
    assert.equal(world.pull.merged, false);
  });

  it("writes no closing comment in a finish Job", async () => {
    const world = await reviewWorld();
    mergePull(world, world.pull);
    const closing = closer(() => world.issues.github, () => world.issues.main);
    closeOn(world.issues.github, "GET /repos/acme/app/pulls", () => closing.close());
    const result = await job("finish", world.issues.github, {
      finish: (context, client) => runFinishStage(context, client, world.reviewDeps),
    });
    assertClosed(result);
    closing.assertSilent();
    assert.deepEqual(world.issues.marked("delivered"), []);
  });
});

describe("an Issue closed during a route Job", () => {
  it("writes no repair record and no pending comment", async () => {
    const issues = fakeIssues(fakeIssue({ labels: ["scope", "pending"] }));
    const closing = closer(() => issues.github, () => issues.main);
    closeOn(issues.github, "GET /repos/acme/app/issues/1/comments",
      () => closing.close());
    const result = await job("route", issues.github);
    assertClosed(result);
    closing.assertSilent();
    assert.deepEqual(issues.main.comments, []);
  });

  it("reports its own failure's code while the Issue is open", async () => {
    const issues = fakeIssues(fakeIssue());
    const result = await job("route", issues.github, {}, { NIBFIN_GITHUB_TOKEN: "" });
    assert.equal(result.cause, "STAGE_INPUT_INVALID");
  });
});

describe("a failure the stage already asked a person about", () => {
  it("is not asked about again, and its own code is reported", async () => {
    const workspace = await makeCommittedWorkspace("closed-asked-");
    const issues = fakeIssues(fakeIssue());
    const original = new StageError("STAGE_GIT_FAILED", "git failed");
    const result = await job("scope", issues.github, {
      scope: () => Promise.reject(new PersonAskedError(original)),
    }, { NIBFIN_WORKSPACE: workspace });
    assert.equal(result.code, 1);
    assert.equal(result.cause, "STAGE_GIT_FAILED");
    assert.equal(sent(issues.github), 0);
  });
});

describe("the pending report of a failure on a closed Issue", () => {
  it("is refused, and the failure stays in the log", async () => {
    const workspace = await makeCommittedWorkspace("closed-pending-");
    const issues = fakeIssues(fakeIssue());
    const result = await job("deliver", issues.github, {
      deliver: () => {
        issues.main.state = "closed";
        return Promise.reject(new StageError("STAGE_GIT_FAILED", "git failed"));
      },
    }, { NIBFIN_WORKSPACE: workspace });
    assertClosed(result);
    assert.match(result.stderr, /STAGE_GIT_FAILED: git failed[^]*ISSUE_CLOSED/);
    assert.equal(sent(issues.github), 0);
  });
});
