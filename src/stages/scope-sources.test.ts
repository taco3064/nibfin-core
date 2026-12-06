import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { GitHubError } from "../github/index.ts";
import { namedRuns, unreadableReason } from "./scope-sources.ts";

describe("namedRuns", () => {
  it("finds every run URL once, in the order it first appears", () => {
    const text = [
      "[run](https://github.com/acme/app.js/actions/runs/12/job/3?pr=1)",
      "https://github.com/Acme/App.js/actions/runs/12/attempts/2",
      "https://github.com/a-b/c_d/actions/runs/5",
      "not a run: https://github.com/acme/app/actions/runs/x",
      "https://github.com/acme/app/actions/runs/012",
    ].join("\n");
    assert.deepEqual(namedRuns(text), [
      {
        owner: "acme",
        repo: "app.js",
        runId: 12,
        url: "https://github.com/acme/app.js/actions/runs/12",
      },
      {
        owner: "a-b",
        repo: "c_d",
        runId: 5,
        url: "https://github.com/a-b/c_d/actions/runs/5",
      },
      {
        owner: "acme",
        repo: "app",
        runId: 12,
        url: "https://github.com/acme/app/actions/runs/12",
      },
    ]);
  });
});

describe("unreadableReason", () => {
  it("leaves a failure that is not a GitHubError to the caller", () => {
    assert.equal(unreadableReason(new Error("broke"), (text) => text), undefined);
  });

  it("redacts the reason", () => {
    const cause = { status: 404, response: { data: { message: "No ghs_x here" } } };
    const error = new GitHubError("GITHUB_READ_FAILED", "read jobs", cause);
    assert.equal(
      unreadableReason(error, (text) => text.replace("ghs_x", "***")),
      "read jobs: read failed (HTTP 404: No *** here)",
    );
  });
});
