import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { wakeTargetOf } from "./wake-target.ts";

const repo = { owner: "acme", repo: "app" };

describe("wakeTargetOf", () => {
  it("needs no execution repository", () => {
    const issue = {
      sender: { login: "ann" },
      issue: { number: 1, labels: [{ name: "scope" }] },
    };
    assert.deepEqual(wakeTargetOf("issues", issue, repo), {
      kind: "wake",
      target: { issue: 1 },
      writer: "ann",
    });
    assert.deepEqual(wakeTargetOf("status", { sha: "abc" }, repo), {
      kind: "wake",
      target: { sha: "abc" },
      writer: undefined,
    });
  });

  it("wakes or skips a review by its branch, then needs its sender", () => {
    const review = (ref: string, login?: string) => ({
      ...(login === undefined ? {} : { sender: { login } }),
      pull_request: { head: { ref, repo: { full_name: "acme/app" } } },
    });
    assert.deepEqual(wakeTargetOf("pull_request_review", review("main"), repo), {
      kind: "skip",
      reason: "A review on a pull request that is not Nibfin's; not routed",
    });
    assert.deepEqual(
      wakeTargetOf("pull_request_review", review("nibfin/issue-3", "bob"), repo),
      { kind: "wake", target: { branch: "nibfin/issue-3" }, writer: "bob" },
    );
    assert.throws(
      () => wakeTargetOf("pull_request_review", review("nibfin/issue-3"), repo),
      { code: "STAGE_INPUT_INVALID" },
    );
  });
});
