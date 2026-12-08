import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  decideDelivery,
  type DeliveryContext,
  subscribedEvents,
  titleChange,
} from "./events.ts";

const context = (
  registered: string[] = ["acme/app"],
  accepted: number[] = [100],
): DeliveryContext => ({
  isRegistered: (repo) =>
    Promise.resolve(registered.includes(repo.toLowerCase())),
  isAccepted: (id) => Promise.resolve(accepted.includes(id)),
});

const repository = { full_name: "acme/app", default_branch: "main" };
const issues = (issue: Record<string, unknown>, action = "labeled") => ({
  action,
  sender: { login: "ann" },
  repository,
  issue: { number: 5, labels: [{ name: "scope" }], ...issue },
  label: { name: "scope" },
});

describe("subscribed events", () => {
  it("are the events and actions that wake an Issue", () => {
    assert.deepEqual(subscribedEvents, {
      issues: [
        "opened",
        "reopened",
        "closed",
        "assigned",
        "unassigned",
        "labeled",
        "unlabeled",
      ],
      pull_request_review: ["submitted"],
      workflow_run: ["completed"],
      check_suite: ["completed"],
      status: "any",
      push: "any",
    });
  });
});

describe("issue titles", () => {
  const named = (issue: Record<string, unknown> = {}, action = "edited") =>
    issues({ state: "open", title: "Fix it", ...issue }, action);
  const kept = { repo: "acme/app", issue: 5, title: "Fix it" };
  const gone = { repo: "acme/app", issue: 5 };

  it("keeps the title of an open Issue whatever the action", () => {
    for (const action of ["edited", "opened", "labeled", "pinned"]) {
      assert.deepEqual(titleChange("issues", named({}, action)), kept);
    }
  });

  it("drops it for a closed, deleted or transferred Issue and an unusable title", () => {
    for (const payload of [
      named({ state: "closed" }, "closed"),
      named({ state: undefined }),
      named({}, "deleted"),
      named({}, "transferred"),
      named({ title: undefined }),
      named({ title: "" }),
      named({ title: 7 }),
    ]) {
      assert.deepEqual(titleChange("issues", payload), gone);
    }
  });

  it("says nothing of other events or payloads naming no Issue, without throwing", () => {
    assert.equal(titleChange("pull_request_review", named()), undefined);
    for (const payload of [
      null,
      "text",
      {},
      { repository: null, issue: null },
      { ...named(), repository: undefined },
      { ...named(), repository: { full_name: "app" } },
      { ...named(), repository: { full_name: 7 } },
      { ...named(), issue: undefined },
      named({ number: "5" }),
      named({ number: 0 }),
      named({ number: 1.5 }),
    ]) {
      assert.equal(titleChange("issues", payload), undefined);
    }
  });
});

describe("deliveries", () => {
  it("ignores events and actions outside the subscription", async () => {
    for (const [name, action] of [
      ["issues", "status_changed"],
      ["issues", undefined],
      ["ping", undefined],
      ["installation", "created"],
      ["toString", undefined],
    ] as const) {
      const payload = { ...issues({}), action };
      assert.deepEqual(await decideDelivery(name, payload, context()), {
        state: "ignored",
        code: "EVENT_IGNORED",
      });
    }
  });

  it("ignores a repository that is unknown or not registered", async () => {
    const unknown = { ...issues({}), repository: {} };
    assert.deepEqual(await decideDelivery("issues", unknown, context()), {
      state: "ignored",
      code: "REPO_UNKNOWN",
    });
    const other = { ...issues({}), repository: { full_name: "acme/other" } };
    assert.deepEqual(await decideDelivery("issues", other, context()), {
      state: "ignored",
      code: "REPO_NOT_REGISTERED",
      repo: "acme/other",
    });
  });

  it("wakes an Issue's route for a registered repository without case", async () => {
    const payload = { ...issues({}), repository: { full_name: "Acme/App" } };
    assert.deepEqual(await decideDelivery("issues", payload, context()), {
      state: "wake",
      wake: {
        repo: "Acme/App",
        subject: { issue: 5 },
        stage: "route",
        writers: ["ann"],
        unconditional: false,
      },
    });
  });

  it("keeps the first Assignee, none for an empty list, and drops others", async () => {
    const decide = async (assignees: unknown) => {
      const decision = await decideDelivery("issues", issues({ assignees }), context());
      return decision.state === "wake" ? decision.wake.assignee : decision;
    };
    assert.equal(await decide([{ id: 100 }, { id: 7 }]), 100);
    assert.equal(await decide([]), null);
    assert.equal(await decide([{ login: "x" }]), undefined);
    assert.equal(await decide(["x"]), undefined);
    assert.equal(await decide(null), undefined);
    assert.deepEqual(await decide([{ id: 7 }, { id: 100 }]), {
      state: "ignored",
      code: "ASSIGNEE_NOT_SERVED",
      repo: "acme/app",
    });
  });

  it("skips what wakeOf skips", async () => {
    const own = { ...issues({}), label: { name: "shaped" } };
    assert.deepEqual(await decideDelivery("issues", own, context()), {
      state: "ignored",
      code: "WAKE_SKIPPED",
      repo: "acme/app",
    });
  });

  it("wakes the Issue of a Nibfin branch and nothing for another branch", async () => {
    const review = (ref: string) => ({
      action: "submitted",
      sender: { login: "bob" },
      repository,
      pull_request: { head: { ref, repo: { full_name: "acme/app" } } },
    });
    const decision = await decideDelivery(
      "pull_request_review",
      review("nibfin/issue-9-cd-2"),
      context(),
    );
    assert.deepEqual(decision, {
      state: "wake",
      wake: {
        repo: "acme/app",
        subject: { issue: 9 },
        stage: "route",
        writers: ["bob"],
        unconditional: false,
      },
    });
    const suite = {
      action: "completed",
      repository,
      check_suite: { app: { slug: "ci" }, head_branch: "feature" },
    };
    assert.deepEqual(await decideDelivery("check_suite", suite, context()), {
      state: "ignored",
      code: "WAKE_NO_ISSUE",
      repo: "acme/app",
    });
  });

  it("wakes a commit without a writer", async () => {
    const push = { repository, ref: "refs/heads/main", after: "abc" };
    assert.deepEqual(await decideDelivery("push", push, context()), {
      state: "wake",
      wake: {
        repo: "acme/app",
        subject: { sha: "abc" },
        stage: "route",
        writers: [],
        unconditional: true,
      },
    });
  });

  it("answers 400 for a payload without a field its event always has", async () => {
    await assert.rejects(decideDelivery("status", { repository }, context()), {
      status: 400,
      code: "STAGE_INPUT_INVALID",
      message: "The status event has no sha",
    });
    await assert.rejects(decideDelivery("issues", null, context()), {
      status: 400,
      code: "WEBHOOK_PAYLOAD_INVALID",
    });
  });

  it("passes on any other failure as it is", async () => {
    const payload = {
      action: "opened",
      repository,
      get issue(): never {
        throw new RangeError("broken");
      },
    };
    await assert.rejects(decideDelivery("issues", payload, context()), RangeError);
  });
});

describe("verification deliveries", () => {
  it("wakes the repository's verify job for a dispatched default-branch run",
    async () => {
      const payload = {
        action: "completed",
        repository,
        workflow_run: {
          event: "workflow_dispatch",
          head_branch: "main",
          head_sha: "a".repeat(40),
        },
      };
      assert.deepEqual(await decideDelivery("workflow_run", payload, context()), {
        state: "wake",
        wake: {
          repo: "acme/app",
          subject: { verify: true },
          stage: "verify",
          writers: [],
          unconditional: true,
        },
      });
    });
});
