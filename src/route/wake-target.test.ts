import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { StageError } from "../stages/errors.ts";
import { type WakePayload, wakeTargetOf } from "./wake-target.ts";

const repo = { owner: "acme", repo: "app" };
const sha = "abc1234";

function decide(name: string, payload: WakePayload) {
  return wakeTargetOf(name, payload, repo);
}

function skips(name: string, payload: WakePayload, reason: string) {
  assert.deepEqual(decide(name, payload), { kind: "skip", reason });
}

function wakes(name: string, payload: WakePayload, target: unknown, writer?: string) {
  assert.deepEqual(decide(name, payload), { kind: "wake", target, writer });
}

function rejects(run: () => unknown, message: string) {
  assert.throws(run, (error: unknown) => {
    assert.ok(error instanceof StageError);
    assert.equal(error.code, "STAGE_INPUT_INVALID");
    assert.equal(error.message, message);
    return true;
  });
}

const labels = (...names: string[]) => names.map((name) => ({ name }));
const issueEvent = (overrides: WakePayload = {}): WakePayload => ({
  action: "opened",
  sender: { login: "ann" },
  issue: { number: 1, labels: labels("scope") },
  ...overrides,
});
const review = (ref: string | undefined, fullName: string | null = "acme/app") => ({
  sender: { login: "ann" },
  pull_request: {
    head: { ref, repo: fullName === null ? null : { full_name: fullName } },
  },
});
const pullRun = (branch: string | null, fullName: string | null = "acme/app") => ({
  workflow_run: {
    event: "pull_request",
    head_branch: branch,
    head_sha: sha,
    head_repository: fullName === null ? null : { full_name: fullName },
  },
});

describe("wakeTargetOf issues", () => {
  it("wakes an Issue with scope or request for its sender", () => {
    wakes("issues", issueEvent(), { issue: 1 }, "ann");
    const request = issueEvent({ issue: { number: 1, labels: labels("request") } });
    wakes("issues", request, { issue: 1 }, "ann");
    for (const action of ["assigned", "unassigned", "closed", "reopened"]) {
      wakes("issues", issueEvent({ action }), { issue: 1 }, "ann");
    }
  });

  it("skips an Issue without scope or request", () => {
    const reason = "acme/app#1 has no scope or request label; not routed";
    const shaped = issueEvent({ issue: { number: 1, labels: labels("shaped") } });
    skips("issues", shaped, reason);
    skips("issues", issueEvent({ issue: { number: 1 } }), reason);
  });

  it("skips Nibfin's own shaped and delivered label changes only", () => {
    const open = { number: 1, state: "open", labels: labels("scope") };
    for (const action of ["labeled", "unlabeled"]) {
      for (const name of ["shaped", "delivered"]) {
        const event = issueEvent({ action, label: { name }, issue: open });
        skips(
          "issues",
          event,
          `Nibfin's own label change (${action} ${name}); not routed`,
        );
      }
      for (const name of ["scope", "pause", "pending"]) {
        wakes("issues", issueEvent({ action, label: { name } }), { issue: 1 }, "ann");
      }
    }
    const opened = issueEvent({ label: { name: "shaped" } });
    wakes("issues", opened, { issue: 1 }, "ann");
    wakes("issues", issueEvent({ action: "labeled" }), { issue: 1 }, "ann");
  });

  it("wakes when delivered is added to an Issue that is not open", () => {
    const delivered = { action: "labeled", label: { name: "delivered" } };
    const closed = { number: 1, state: "closed", labels: labels("scope", "delivered") };
    wakes("issues", issueEvent({ ...delivered, issue: closed }), { issue: 1 }, "ann");
    const unknown = { number: 1, labels: labels("scope", "delivered") };
    wakes("issues", issueEvent({ ...delivered, issue: unknown }), { issue: 1 }, "ann");
    for (const [action, name] of [
      ["unlabeled", "delivered"],
      ["labeled", "shaped"],
      ["unlabeled", "shaped"],
    ]) {
      skips(
        "issues",
        issueEvent({ action, label: { name }, issue: closed }),
        `Nibfin's own label change (${action} ${name}); not routed`,
      );
    }
  });

  it("wakes a delivery by hand in either order, with or without scope", () => {
    const delivered = { name: "delivered" };
    for (const names of [["scope", "delivered"], ["delivered"]]) {
      const issue = { number: 1, state: "closed", labels: labels(...names) };
      // Closed first, then labeled.
      const labeled = issueEvent({ action: "labeled", label: delivered, issue });
      wakes("issues", labeled, { issue: 1 }, "ann");
      // Labeled first, then closed.
      const closed = issueEvent({ action: "closed", issue });
      wakes("issues", closed, { issue: 1 }, "ann");
    }
  });

  it("skips every other event of an Issue without scope or request", () => {
    const reason = "acme/app#1 has no scope or request label; not routed";
    const label = { name: "delivered" };
    const open = { number: 1, state: "open", labels: labels("delivered") };
    skips("issues", issueEvent({ action: "labeled", label, issue: open }), reason);
    const undelivered = { number: 1, state: "closed", labels: [] };
    skips("issues", issueEvent({ action: "closed", issue: undelivered }), reason);
    skips("issues", issueEvent({ action: "closed", issue: { number: 1 } }), reason);
    const closed = { number: 1, state: "closed", labels: labels("delivered") };
    for (const action of ["opened", "reopened", "assigned", "unlabeled"]) {
      skips("issues", issueEvent({ action, issue: closed }), reason);
    }
    const other = { action: "labeled", label: { name: "pause" }, issue: closed };
    skips("issues", issueEvent(other), reason);
  });

  it("rejects an event without its Issue or sender", () => {
    rejects(() => decide("issues", {}), "The issues event has no issue");
    rejects(
      () => decide("issues", issueEvent({ sender: {} })),
      "The issues event has no sender",
    );
  });
});

describe("wakeTargetOf pull_request_review", () => {
  it("wakes the branch of a same-repository Nibfin pull request for its sender", () => {
    const event = "pull_request_review";
    wakes(event, review("nibfin/issue-3"), { branch: "nibfin/issue-3" }, "ann");
  });

  it("skips other branches and pull requests from other repositories", () => {
    const event = "pull_request_review";
    const other = "A review on a pull request that is not Nibfin's; not routed";
    skips(event, review("feature"), other);
    skips(event, review(undefined), other);
    skips(event, {}, other);
    skips(
      event,
      review("nibfin/issue-3", "fork/app"),
      "A review on a pull request from fork/app; not routed",
    );
    skips(
      event,
      review("nibfin/issue-3", null),
      "A review on a pull request from an unknown repository; not routed",
    );
  });

  it("rejects a review without its sender", () => {
    const { pull_request } = review("nibfin/issue-3");
    rejects(
      () => decide("pull_request_review", { pull_request }),
      "The pull_request_review event has no sender",
    );
  });
});

describe("wakeTargetOf workflow_run", () => {
  it("wakes the branch of a same-repository Nibfin pull request run", () => {
    wakes("workflow_run", pullRun("nibfin/issue-4-cd-1"), {
      branch: "nibfin/issue-4-cd-1",
    });
  });

  it("never falls back to the commit of a filtered pull request run", () => {
    const other = "A run of a pull request that is not Nibfin's; not routed";
    skips("workflow_run", pullRun("feature"), other);
    skips("workflow_run", pullRun(null), other);
    skips(
      "workflow_run",
      pullRun("nibfin/issue-4", "fork/app"),
      "A pull request from fork/app; not routed",
    );
    skips(
      "workflow_run",
      pullRun("nibfin/issue-4", null),
      "A pull request from an unknown repository; not routed",
    );
  });

  it("wakes the head commit of any other run", () => {
    const run = { event: "push", head_branch: "main", head_sha: sha };
    wakes("workflow_run", { workflow_run: run }, { sha });
  });

  it("wakes the verification line for a dispatched default-branch run", () => {
    const run = { event: "workflow_dispatch", head_branch: "main", head_sha: sha };
    const repository = { default_branch: "main" };
    wakes("workflow_run", { repository, workflow_run: run }, { verify: true });
    const other = { ...run, head_branch: "feature" };
    wakes("workflow_run", { repository, workflow_run: other }, { sha });
    // Without a named default branch the run is routed by its commit.
    wakes("workflow_run", { workflow_run: run }, { sha });
  });

  it("rejects a run without its head commit", () => {
    const message = "The workflow_run event has no head_sha";
    rejects(() => decide("workflow_run", { workflow_run: { event: "push" } }), message);
    rejects(() => decide("workflow_run", {}), message);
  });
});

describe("wakeTargetOf check_suite, status and push", () => {
  it("wakes the branch of a check suite of another app", () => {
    const suite = { app: { slug: "ci-app" }, head_branch: "nibfin/issue-5" };
    wakes("check_suite", { check_suite: suite }, { branch: "nibfin/issue-5" });
    const noApp = { app: null, head_branch: "main" };
    wakes("check_suite", { check_suite: noApp }, { branch: "main" });
  });

  it("skips a check suite of GitHub Actions or of no branch", () => {
    const reason = "A check suite of GitHub Actions or of no branch; not routed";
    const actions = { app: { slug: "github-actions" }, head_branch: "nibfin/issue-5" };
    skips("check_suite", { check_suite: actions }, reason);
    for (const branch of [null, ""]) {
      const suite = { app: { slug: "ci-app" }, head_branch: branch };
      skips("check_suite", { check_suite: suite }, reason);
    }
    skips("check_suite", {}, reason);
  });

  it("wakes the commit of a status", () => {
    wakes("status", { sha }, { sha });
    rejects(() => decide("status", {}), "The status event has no sha");
  });

  it("wakes the new commit of a push to the default branch only", () => {
    const main = { default_branch: "main" };
    wakes("push", { repository: main, ref: "refs/heads/main", after: sha }, { sha });
    const reason = "A push to a branch that is not the default branch; not routed";
    skips("push", { repository: main, ref: "refs/heads/feature", after: sha }, reason);
    skips("push", { repository: main, ref: "refs/tags/main", after: sha }, reason);
    skips("push", { ref: "refs/heads/main", after: sha }, reason);
    rejects(
      () => decide("push", { repository: main, ref: "refs/heads/main" }),
      "The push event has no after",
    );
  });

  it("does not route any other event", () => {
    skips("pull_request", {}, "The pull_request event is not routed");
  });
});

describe("wakeTargetOf with fields of the wrong type", () => {
  const invalid = (name: string, field: string) =>
    `The ${name} event has no ${field}`;

  it("ignores labels that are not a list or entries that are not named", () => {
    skips(
      "issues",
      { ...issueEvent(), issue: { number: 1, labels: "scope" } },
      "acme/app#1 has no scope or request label; not routed",
    );
    wakes(
      "issues",
      {
        ...issueEvent(),
        issue: { number: 1, labels: [null, 7, { name: 3 }, ...labels("scope")] },
      },
      { issue: 1 },
      "ann",
    );
    skips(
      "issues",
      { action: "closed", issue: { number: 1, labels: [null] } },
      "acme/app#1 has no scope or request label; not routed",
    );
  });

  it("treats a field an event always has as missing", () => {
    rejects(
      () => decide(
        "issues",
        issueEvent({ issue: { number: "5", labels: labels("scope") } }),
      ),
      invalid("issues", "issue"),
    );
    rejects(
      () => decide("issues", issueEvent({ sender: { login: 7 } })),
      invalid("issues", "sender"),
    );
    rejects(
      () => decide(
        "pull_request_review",
        { ...review("nibfin/issue-1"), sender: { login: 7 } },
      ),
      invalid("pull_request_review", "sender"),
    );
    rejects(() => decide("status", { sha: {} }), invalid("status", "sha"));
    rejects(
      () => decide("push", {
        repository: { default_branch: "main" },
        ref: "refs/heads/main",
        after: 1,
      }),
      invalid("push", "after"),
    );
    rejects(
      () => decide("workflow_run", { workflow_run: { event: "push", head_sha: 3 } }),
      invalid("workflow_run", "head_sha"),
    );
  });

  it("ignores any other field of the wrong type", () => {
    skips(
      "pull_request_review",
      review(5 as unknown as string),
      "A review on a pull request that is not Nibfin's; not routed",
    );
    wakes(
      "workflow_run",
      {
        repository: { default_branch: null },
        workflow_run: { event: "workflow_dispatch", head_branch: null, head_sha: sha },
      },
      { sha },
    );
    skips(
      "push",
      { repository: { default_branch: null }, ref: "refs/heads/null", after: sha },
      "A push to a branch that is not the default branch; not routed",
    );
    skips(
      "issues",
      {
        action: "labeled",
        label: { name: 3 },
        issue: { number: 1, state: 4, labels: [] },
      },
      "acme/app#1 has no scope or request label; not routed",
    );
  });
});
