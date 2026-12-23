import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fc from "fast-check";
import { decideDelivery, type DeliveryContext, subscribedEvents } from "./events.ts";
import { WorkerError } from "./http.ts";

/** A context whose answers are given; every repository name is asked as it is. */
const context = (registered: boolean, accepted: boolean): DeliveryContext => ({
  isRegistered: () => Promise.resolve(registered),
  isAccepted: () => Promise.resolve(accepted),
});

/** The delivery is ignored, wakes with well-typed fields, or is a defined 400. */
async function isNormal(
  eventName: string,
  value: unknown,
  registered: boolean,
  accepted: boolean,
) {
  try {
    const answers = context(registered, accepted);
    const decision = await decideDelivery(eventName, value, answers);
    if (decision.state === "wake") {
      const { repo, subject, writers } = decision.wake;
      assert.equal(typeof repo, "string");
      if ("issue" in subject) {
        assert.equal(typeof subject.issue, "number");
      } else if ("sha" in subject) {
        assert.equal(typeof subject.sha, "string");
      } else {
        assert.equal(subject.verify, true);
      }
      assert.ok(writers.every((writer) => typeof writer === "string"));
    }
  } catch (error) {
    assert.ok(error instanceof WorkerError, String(error));
    assert.equal(error.status, 400);
    assert.ok(["STAGE_INPUT_INVALID", "WEBHOOK_PAYLOAD_INVALID"].includes(error.code));
  }
}

const eventName = fc.oneof(
  fc.constantFrom(...Object.keys(subscribedEvents)),
  fc.string(),
);
const field = (valid: fc.Arbitrary<unknown>) => fc.oneof(valid, fc.jsonValue());
const optional = (shape: Record<string, fc.Arbitrary<unknown>>) =>
  fc.oneof(fc.record(shape, { requiredKeys: [] }), fc.jsonValue());
const text = (...values: string[]) => field(fc.constantFrom(...values));
const sha = text("abc1234", "");
const branch = text("main", "nibfin/issue-5", "other");
const named = fc.record(
  { name: text("scope", "request", "delivered", "shaped") },
  { requiredKeys: [] },
);

const payload = fc.record(
  {
    action: text("opened", "labeled", "closed", "completed", "submitted"),
    repository: optional({
      full_name: text("acme/app", "bad"),
      default_branch: branch,
    }),
    sender: optional({ login: text("ann") }),
    issue: optional({
      number: field(fc.integer({ min: 1 })),
      state: text("open", "closed"),
      labels: field(fc.array(fc.oneof(named, fc.jsonValue()), { maxLength: 3 })),
      assignees: field(fc.array(optional({ id: field(fc.integer()) }), { maxLength: 2 })),
      title: text("Add it", ""),
    }),
    label: optional({ name: text("scope", "delivered", "shaped") }),
    pull_request: optional({
      head: optional({ ref: branch, repo: optional({ full_name: text("acme/app") }) }),
    }),
    workflow_run: optional({
      event: text("workflow_dispatch", "pull_request", "push"),
      head_branch: branch,
      head_sha: sha,
      head_repository: optional({ full_name: text("acme/app") }),
    }),
    check_suite: optional({
      app: optional({ slug: text("github-actions") }),
      head_branch: branch,
    }),
    sha,
    ref: text("refs/heads/main", "refs/heads/other"),
    after: sha,
  },
  { requiredKeys: [] },
);

describe("decideDelivery fuzz", () => {
  it("answers any JSON value as a decision or a defined 400", async () => {
    await fc.assert(
      fc.asyncProperty(eventName, fc.jsonValue(), fc.boolean(), fc.boolean(), isNormal),
      { seed: 1243, numRuns: 300 },
    );
  });

  it("does the same for payloads shaped like a webhook body", async () => {
    await fc.assert(
      fc.asyncProperty(eventName, payload, fc.boolean(), fc.boolean(), isNormal),
      { seed: 1244, numRuns: 1000 },
    );
  });
});
