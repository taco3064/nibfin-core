import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { describe, it } from "node:test";
import { fakeToken, rejection, verifyAfterMerge } from "../github/fake-github.test.ts";
import { checkRun } from "../github/fixtures.test.ts";
import { StageError } from "./errors.ts";
import { branch } from "./fake-delivery.test.ts";
import { commitFile, fixtureGit, git } from "./fake-git.test.ts";
import {
  addPullComment,
  addReview,
  mergePull,
  requireApprovals,
  type ReviewWorld,
  reviewWorld,
} from "./fake-review.test.ts";
import { agentResult, type AgentStep, shapeVersion } from "./fake-job.test.ts";
import { checkoutReviewedHead } from "./git.ts";
import { runFinishStage } from "./review.ts";

const basic = Buffer.from(`x-access-token:${fakeToken}`).toString("base64");

function verdict(world: () => ReviewWorld, value: Record<string, unknown>) {
  return (): string => agentResult({ reviewedHead: world().head, ...value });
}

/** A review world whose scripted agent runs can read the world once it exists. */
async function world(steps: (w: () => ReviewWorld) => AgentStep[], noShape = false) {
  const holder: { world?: ReviewWorld } = {};
  const get = () => holder.world!;
  holder.world = await reviewWorld({ steps: steps(get), noShape });
  return holder.world;
}

function prCommentBodies(w: ReviewWorld): string[] {
  return (w.pullComments.get(7) ?? []).map((comment) => comment.body);
}

/** No token in a Git argument, agent run or log; Core's repository is removed. */
function assertNoTokenLeak(w: ReviewWorld) {
  for (const call of w.git.calls) {
    const args = call.args.join(" ");
    assert.ok(!args.includes(fakeToken) && !args.includes(basic), args);
    if (call.env.GIT_CONFIG_COUNT !== undefined) {
      assert.notEqual(call.cwd, w.fixture.workspace);
    }
  }
  for (const run of w.agent.runs) {
    const text = JSON.stringify(run);
    assert.ok(!text.includes(fakeToken) && !text.includes(basic));
  }
  for (const line of w.agent.logs) {
    assert.ok(!line.includes(fakeToken));
  }
  const left = readdirSync(w.fixture.root).filter((name) =>
    name.startsWith("nibfin-review-"),
  );
  assert.deepEqual(left, []);
}

describe("runReviewStage review", () => {
  it("reviews the pinned head read-only and sends problems back", async () => {
    const w = await world((get) => [
      (options) => {
        const head = git(get().fixture.workspace, "rev-parse", "HEAD");
        assert.equal(head, get().head);
        assert.match(options.prompt, /Your role is PR review\./);
        assert.match(options.prompt, /widget\.txt/);
        assert.match(options.prompt, new RegExp(`pinned head ${get().head}`));
        assert.match(options.prompt, /requires no checks and the head has none\./);
        assert.match(options.prompt, /## Approved Shape\n\n## Plan/);
        assert.match(options.prompt, /git show refs\/remotes\/origin\/main:<path>/);
        return verdict(get, { outcome: "problems", problems: ["Fix A", "Fix B"] })();
      },
    ]);
    assert.equal(await w.review(), 0);
    assert.deepEqual(w.next(), { stage: "deliver", reason: "review", progressed: true });
    assert.deepEqual(prCommentBodies(w), [
      `<!-- nibfin:review -->\nReviewed head: ${w.head}\n` +
        `Reviewed Shape: ${shapeVersion(w.issues)}\n\n` +
        "Problems found in the review:\n\n- Fix A\n- Fix B",
    ]);
    assert.equal(w.agent.runs.length, 1);
    assert.deepEqual(w.agent.skillReads, ["shape"]);
    assert.equal(git(w.fixture.workspace, "rev-parse", "--abbrev-ref", "HEAD"), "HEAD");
    assertNoTokenLeak(w);
  });

  it("reuses a review comment that already records the head", async () => {
    const w = await world(() => []);
    const lines = `Reviewed head: ${w.head}\nReviewed Shape: ${shapeVersion(w.issues)}`;
    addPullComment(w, 7, `<!-- nibfin:review -->\n${lines}\n\nX`);
    assert.equal(await w.review(), 0);
    assert.deepEqual(w.next(), { stage: "deliver", reason: "review", progressed: false });
    assert.deepEqual(w.agent.runs, []);
    assert.deepEqual(w.git.calls, []);
    assert.deepEqual(w.issues.github.writes(), []);
  });

  it("reviews again when the comment records an older head", async () => {
    const w = await world((get) => [verdict(get, { outcome: "clean" })]);
    addPullComment(w, 7, "<!-- nibfin:review -->\nReviewed head: abcdef1\n\nX");
    addPullComment(w, 7, `<!-- nibfin:review -->\nReviewed head: ${w.head}`, 99);
    assert.equal(await w.review(), 0);
    assert.equal(w.agent.runs.length, 1);
    assert.equal(w.mergeRequests.length, 1);
  });

  it("rejects a result for another head without writing", async () => {
    const other = () => agentResult({ outcome: "clean", reviewedHead: "0".repeat(40) });
    const w = await world(() => [other, other]);
    const error = await rejection(w.review());
    assert.equal((error as StageError).code, "STAGE_RESULT_INVALID");
    assert.deepEqual(w.next(), { stage: null, reason: null, progressed: false });
    assert.deepEqual(w.issues.github.writes(), []);
    assertNoTokenLeak(w);
  });

  it("stops without writing when the head moved during the review", async () => {
    const w = await world((get) => [
      () => {
        const { fixture, pull } = get();
        pull.sha = commitFile(fixture.other, "more.txt", "more\n", "feat: more");
        git(fixture.other, "push", "--quiet", "origin", branch);
        return verdict(get, { outcome: "problems", problems: ["X"] })();
      },
    ]);
    assert.equal(await w.review(), 0);
    assert.deepEqual(w.next(), { stage: null, reason: null, progressed: true });
    assert.deepEqual(w.issues.github.writes(), []);
    assert.match(w.agent.logs.at(-1)!, /moved on during the review/);
  });

  it("reports a blocked review on the Issue", async () => {
    const w = await world((get) => [
      verdict(get, { outcome: "blocked", reason: "The authority is missing." }),
    ]);
    const error = await rejection(w.review());
    assert.equal((error as StageError).code, "STAGE_BLOCKED");
    assert.deepEqual(w.next(), { stage: null, reason: null, progressed: true });
    assert.deepEqual(
      w.issues.marked("review-blocked").map((comment) => comment.body),
      [
        "<!-- nibfin:review-blocked -->\nThe review is blocked (PR review).\n\n" +
          "The authority is missing.",
      ],
    );
    assert.deepEqual(prCommentBodies(w), []);
  });

  it("posts the notes beside the problems", async () => {
    const result = { outcome: "problems", problems: ["P"], notes: ["Not compared."] };
    const w = await world((get) => [verdict(get, result)]);
    assert.equal(await w.review(), 0);
    assert.match(
      prCommentBodies(w)[0],
      /review:\n\n- P\n\nNotes:\n\n- Not compared\.$/,
    );
  });

  it("adds the notes to a blocked review's reason", async () => {
    const result = { outcome: "blocked", reason: "R.", notes: ["Not compared."] };
    const w = await world((get) => [verdict(get, result)]);
    await rejection(w.review());
    assert.match(
      w.issues.marked("review-blocked")[0].body,
      /R\.\n\nNotes:\n\n- Not compared\.$/,
    );
  });

  it("logs a clean review's notes and merges", async () => {
    const result = { outcome: "clean", notes: ["Not compared."] };
    const w = await world((get) => [verdict(get, result)]);
    assert.equal(await w.review(), 0);
    assert.ok(w.agent.logs.includes("Review note: Not compared."));
    assert.equal(w.mergeRequests.length, 1);
    assert.deepEqual(prCommentBodies(w), []);
  });

  it("merges a clean pull request at the reviewed head", async () => {
    const w = await world((get) => [verdict(get, { outcome: "clean" })]);
    assert.equal(await w.review(), 0);
    assert.deepEqual(w.next(), { stage: null, reason: null, progressed: true });
    assert.deepEqual(
      w.mergeRequests.map((request) => request.body),
      [{ sha: w.head, merge_method: "rebase" }],
    );
    assert.ok(w.agent.logs.some((line) => line.startsWith("Merged ")));
    assert.deepEqual(prCommentBodies(w), []);
    assertNoTokenLeak(w);
  });

  it("blocks when the Issue has no approved Shape", async () => {
    const w = await world(() => [], true);
    const error = await rejection(w.review());
    assert.equal((error as StageError).code, "STAGE_BLOCKED");
    assert.match(w.issues.marked("review-blocked")[0].body, /no approved Shape/);
    assert.deepEqual(w.agent.runs, []);
  });

  it("gives the reviewer the required checks of the pinned head", async () => {
    const w = await world((get) => [
      (options) => {
        const { prompt } = options;
        assert.ok(prompt.includes("Title: Add the widget\n\n(no description)"));
        assert.match(prompt, /Required checks of `main` on [0-9a-f]{40}:/);
        assert.ok(
          prompt.includes("- build: success (https://github.com/acme/app/runs/1)"),
        );
        assert.ok(prompt.includes("- lint: success (no URL)"));
        return verdict(get, { outcome: "problems", problems: ["X"] })();
      },
    ]);
    w.issues.main.body = null;
    w.required.push("build", "lint");
    w.checkRuns.set(w.head, [checkRun(1, "build")]);
    w.issues.github.routes.set(`GET /repos/acme/app/commits/${w.head}/statuses`, {
      data: [{ id: 1, context: "lint", state: "success", target_url: null }],
    });
    assert.equal(await w.review(), 0);
    assert.equal(w.agent.runs.length, 1);
  });

  it("gives every check on the head when the base requires none", async () => {
    const w = await world((get) => [
      (options) => {
        const { prompt } = options;
        assert.match(prompt, /`main` requires no checks; all checks on [0-9a-f]{40}:/);
        const build = "- build: success (https://github.com/acme/app/runs/1)";
        assert.ok(prompt.includes(build));
        assert.ok(prompt.includes("- lint: success (no URL)"));
        return verdict(get, { outcome: "problems", problems: ["X"] })();
      },
    ]);
    w.checkRuns.set(w.head, [checkRun(1, "build")]);
    w.issues.github.routes.set(`GET /repos/acme/app/commits/${w.head}/statuses`, {
      data: [{ id: 1, context: "lint", state: "success", target_url: null }],
    });
    assert.equal(await w.review(), 0);
    assert.equal(w.agent.runs.length, 1);
  });

  it("stops before the reviewer while a check on the head fails", async () => {
    const w = await world(() => []);
    w.checkRuns.set(w.head, [checkRun(1, "build", { conclusion: "failure" })]);
    assert.equal(await w.review(), 0);
    assert.deepEqual(w.agent.runs, []);
  });
});

describe("checkoutReviewedHead", () => {
  it("accepts only a full commit SHA", async () => {
    const w = await reviewWorld();
    const error = await rejection(
      checkoutReviewedHead(fixtureGit(w.fixture), { base: "main", head: "abc1234" }),
    );
    assert.equal((error as StageError).code, "STAGE_INPUT_INVALID");
  });
});

describe("runReviewStage mergeability", () => {
  it("asks for a conflict fix when the pull request conflicts", async () => {
    const w = await reviewWorld();
    w.mergeable = false;
    assert.equal(await w.review(), 0);
    assert.deepEqual(w.next(), {
      stage: "deliver",
      reason: "conflict",
      progressed: false,
    });
    assert.deepEqual(w.agent.runs, []);
    assert.deepEqual(w.issues.github.writes(), []);
    assert.match(w.agent.logs.at(-1)!, /conflicts with its base; requesting a fix/);
  });

  it("reads the pull request when it pins the head, before the review", async () => {
    const w = await world((get) => [
      () => {
        const reads = get().issues.github.calls.filter(
          (call) => call.method === "GET" && call.path === "/repos/acme/app/pulls/7",
        );
        assert.equal(reads.length, 1);
        return agentResult({
          reviewedHead: get().head,
          outcome: "problems",
          problems: ["Fix it."],
        });
      },
    ]);
    assert.equal(await w.review(), 0);
    assert.deepEqual(w.next(), { stage: "deliver", reason: "review", progressed: true });
  });
});

/** The actor's `approval-wait` comment recording `head` and `shape`. */
function waitComment(w: ReviewWorld, head = w.head, shape?: string) {
  const version = shape ?? shapeVersion(w.issues);
  const body =
    `<!-- nibfin:approval-wait -->\nReviewed head: ${head}\n` +
    `Reviewed Shape: ${version}\n\nThe Shape review passed.`;
  return addPullComment(w, 7, body);
}

describe("runReviewStage approvals", () => {
  it("waits after a clean review that lacks a writer's approval", async () => {
    const w = await world((get) => [verdict(get, { outcome: "clean" })]);
    requireApprovals(w, 1);
    assert.equal(await w.review(), 0);
    assert.deepEqual(w.next(), { stage: null, reason: null, progressed: true });
    const [body] = prCommentBodies(w);
    assert.match(
      body,
      new RegExp(
        `^<!-- nibfin:approval-wait -->\nReviewed head: ${w.head}\n` +
          `Reviewed Shape: ${shapeVersion(w.issues)}\n`,
      ),
    );
    assert.deepEqual(w.issues.marked("review-blocked"), []);
    assert.deepEqual(w.mergeRequests, []);
  });

  it("merges a recorded passing review once writers approved", async () => {
    const w = await world(() => []);
    requireApprovals(w, 1);
    waitComment(w);
    addReview(w, { id: 1, login: "ann", state: "APPROVED" });
    w.mergeableState = "clean";
    assert.equal(await w.review(), 0);
    assert.deepEqual(w.agent.runs, []);
    assert.deepEqual(
      w.mergeRequests.map((request) => request.body),
      [{ sha: w.head, merge_method: "rebase" }],
    );
  });

  it("keeps waiting without a review or a write while approvals lack", async () => {
    const w = await world(() => []);
    requireApprovals(w, 2);
    addReview(w, { id: 1, login: "ann", state: "APPROVED" });
    waitComment(w);
    // The first run brings the comment up to date; the second leaves it as it is.
    assert.equal(await w.review(), 0);
    assert.deepEqual(w.next(), { stage: null, reason: null, progressed: true });
    assert.match(prCommentBodies(w)[0], /the pull request has 1\./);
    const writes = w.issues.github.writes().length;
    assert.equal(await w.review(), 0);
    assert.deepEqual(w.next(), { stage: null, reason: null, progressed: false });
    assert.equal(w.issues.github.writes().length, writes);
    assert.deepEqual(w.agent.runs, []);
    assert.deepEqual(w.mergeRequests, []);
  });

  it("turns a writer's request for changes on the head into the review fix", async () => {
    const w = await world(() => []);
    requireApprovals(w, 1);
    waitComment(w);
    addReview(w, {
      id: 1,
      login: "bob",
      state: "CHANGES_REQUESTED",
      commitId: "abc1234",
      body: "Older.",
    });
    addReview(w, {
      id: 2,
      login: "ann",
      state: "CHANGES_REQUESTED",
      body: " Rename it. ",
    });
    addReview(w, { id: 3, login: "cy", state: "CHANGES_REQUESTED", body: "Mine." });
    addReview(w, { id: 4, login: "eve", state: "CHANGES_REQUESTED", permission: "none" });
    w.reviewComments.set(3, [
      { path: "a.ts", line: 3, body: "Here.", html_url: "https://x/c1" },
      { path: "b.ts", line: null, body: "File.", html_url: "https://x/c2" },
    ]);
    assert.equal(await w.review(), 0);
    assert.deepEqual(w.next(), { stage: "deliver", reason: "review", progressed: true });
    assert.deepEqual(w.agent.runs, []);
    const review = prCommentBodies(w).find((body) =>
      body.startsWith("<!-- nibfin:review"),
    );
    assert.equal(
      review,
      `<!-- nibfin:review -->\nReviewed head: ${w.head}\n` +
        `Reviewed Shape: ${shapeVersion(w.issues)}\n\n` +
        "`cy` requested changes on this head in a pull request review: " +
        "https://github.com/acme/app/pull/7#pullrequestreview-3\n\nMine.\n\n" +
        "Inline comment on `a.ts:3` (https://x/c1):\n\nHere.\n\n" +
        "Inline comment on `b.ts` (https://x/c2):\n\nFile.",
    );
  });

  it("names a request for changes without text", async () => {
    const w = await world(() => []);
    requireApprovals(w, 0);
    waitComment(w);
    addReview(w, { id: 1, login: "ann", state: "CHANGES_REQUESTED" });
    assert.equal(await w.review(), 0);
    assert.match(prCommentBodies(w)[1], /review-1\n\n\(The review has no text\.\)$/);
  });

  for (const [what, change] of [
    ["another head", (w: ReviewWorld) => waitComment(w, "abcdef1")],
    ["another Shape version", (w: ReviewWorld) => waitComment(w, w.head, "1.0")],
    [
      "no Shape version",
      (w: ReviewWorld) =>
        addPullComment(w, 7, `<!-- nibfin:approval-wait -->\nReviewed head: ${w.head}`),
    ],
  ] as const) {
    it(`reviews again when the wait records ${what}`, async () => {
      const w = await world((get) => [verdict(get, { outcome: "clean" })]);
      change(w);
      assert.equal(await w.review(), 0);
      assert.equal(w.agent.runs.length, 1);
      assert.equal(w.mergeRequests.length, 1);
    });
  }
});

describe("runFinishStage", () => {
  it("asks for the review stage when the head still needs the reviewer", async () => {
    const w = await world(() => []);
    assert.equal(await w.finish(), 0);
    assert.deepEqual(w.next(), { stage: "review", reason: null, progressed: false });
    assert.deepEqual(w.agent.runs, []);
    assert.deepEqual(w.issues.github.writes(), []);
  });

  it("merges a recorded passing review without an agent", async () => {
    const w = await world(() => []);
    requireApprovals(w, 1);
    waitComment(w);
    addReview(w, { id: 1, login: "ann", state: "APPROVED" });
    w.mergeableState = "clean";
    assert.equal(await w.finish(), 0);
    assert.deepEqual(w.agent.runs, []);
    assert.deepEqual(
      w.mergeRequests.map((request) => request.body),
      [{ sha: w.head, merge_method: "rebase" }],
    );
  });
});

describe("runReviewStage with the scripted provider", () => {
  async function scriptedWorld(body?: string) {
    const w = await reviewWorld();
    w.context = { ...w.context, provider: "scripted" };
    if (body !== undefined) {
      w.issues.main.body = body;
    }
    return w;
  }

  it("reviews clean at the pinned head and merges", async () => {
    const w = await scriptedWorld();
    assert.equal(await w.review(), 0);
    assert.deepEqual(w.agent.runs, []);
    assert.deepEqual(
      w.mergeRequests.map((request) => request.body),
      [{ sha: w.head, merge_method: "rebase" }],
    );
    assert.ok(w.agent.logs.includes("Scripted agent: PR review (default)"));
    assertNoTokenLeak(w);
  });

  it("sends scripted problems back on the pinned head", async () => {
    const result = { outcome: "problems", problems: ["Name the widget."] };
    const w = await scriptedWorld(
      `\`\`\`nibfin-script\n${JSON.stringify({ "pr-review": { result } })}\n\`\`\``,
    );
    assert.equal(await w.review(), 0);
    assert.deepEqual(w.next(), { stage: "deliver", reason: "review", progressed: true });
    assert.match(prCommentBodies(w)[0], new RegExp(`Reviewed head: ${w.head}\n`));
    assert.match(prCommentBodies(w)[0], /- Name the widget\.$/);
    assert.deepEqual(w.mergeRequests, []);
  });
});

describe("runFinishStage under the Worker route", () => {
  /** The world's client as `connectBot` builds it, with Worker-route fields. */
  function workerClient(w: ReviewWorld, extra: Record<string, unknown>) {
    return Object.assign(w.issues.github.client, extra);
  }

  function finish(w: ReviewWorld, client: ReturnType<typeof workerClient>) {
    const { repo, issue, token, route, tokens, nextFile } = w.context;
    const context = { repo, issue, token, route, tokens, nextFile };
    return runFinishStage(context, client, w.reviewDeps);
  }

  /** Merges PR 7 without a push run of a Nibfin workflow. */
  function mergeWithoutNibfinRun(w: ReviewWorld, cdRun: boolean) {
    mergePull(w, w.pull);
    w.pushRuns.splice(0, cdRun ? 1 : 2);
  }

  it("closes after green push runs without Nibfin's push workflow", async () => {
    const w = await world(() => []);
    mergeWithoutNibfinRun(w, true);
    assert.equal(await finish(w, workerClient(w, { cd: { kind: "worker" } })), 0);
    assert.equal(w.issues.main.state, "closed");
    assert.ok(w.issues.main.labels.includes("delivered"));
  });

  it("closes as no CD once the job saw the merge commit's push", async () => {
    const w = await world(() => []);
    mergeWithoutNibfinRun(w, false);
    const cd = { kind: "worker", seenCommit: "merge-7" };
    assert.equal(await finish(w, workerClient(w, { cd })), 0);
    assert.equal(w.issues.main.state, "closed");
    assert.ok(w.issues.main.labels.includes("delivered"));
  });

  it("recognises an approval-wait comment the App owner wrote", async () => {
    const w = await world(() => []);
    requireApprovals(w, 1);
    const ownerId = 7001;
    const body =
      `<!-- nibfin:approval-wait -->\nReviewed head: ${w.head}\n` +
      `Reviewed Shape: ${shapeVersion(w.issues)}\n\nThe Shape review passed.`;
    addPullComment(w, 7, body, ownerId);
    addReview(w, { id: 1, login: "ann", state: "APPROVED" });
    w.mergeableState = "clean";
    const ownAuthors = [w.issues.github.client.actor.id, ownerId];
    assert.equal(await finish(w, workerClient(w, { ownAuthors })), 0);
    assert.deepEqual(w.agent.runs, []);
    assert.deepEqual(
      w.mergeRequests.map((request) => request.body),
      [{ sha: w.head, merge_method: "rebase" }],
    );
  });
});

describe("runReviewStage under after-merge verification (#919)", () => {
  it("reviews without CI, whatever the checks say, then merges and closes", async () => {
    const w = await world((get) => [
      (options) => {
        assert.match(options.prompt, /## Delivery mode\n\nThis repository uses after/);
        assert.match(options.prompt, /not a review problem or a reason to wait\./);
        assert.doesNotMatch(options.prompt, /CI results for the pinned head/);
        return verdict(get, { outcome: "clean" })();
      },
    ]);
    verifyAfterMerge(w.issues.github);
    w.required.push("build");
    w.checkRuns.set(w.head, [checkRun(1, "build", { conclusion: "failure" })]);
    assert.equal(await w.review(), 0);
    assert.equal(w.mergeRequests.length, 1);
    assert.equal(w.issues.main.state, "closed");
    assert.deepEqual(w.next(), {
      stage: null,
      reason: null,
      wake: [],
      progressed: true,
    });
  });
});
