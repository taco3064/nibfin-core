import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { GitHubError } from "./errors.ts";
import {
  failure,
  fakeGitHub,
  paged,
  rejection,
  sequence,
} from "./fake-github.test.ts";
import {
  dispatchRepository,
  readDefaultBranch,
  readRepoOwnerId,
  readRun,
  readRunsSince,
} from "./workflow-dispatch.ts";

const runRepo = { owner: "acme", repo: "runner" };
const e2e = { owner: "acme", repo: "e2e" };
const payload = { repository: "acme/app", issue: 7 };

describe("readRepoOwnerId", () => {
  it("returns owner.id from the repository read readDefaultBranch shares", async () => {
    const github = fakeGitHub({
      "GET /repos/acme/runner": {
        data: { default_branch: "trunk", owner: { id: 31, login: "acme" } },
      },
    });
    assert.equal(await readRepoOwnerId(github.client, runRepo), 31);
    assert.equal(await readDefaultBranch(github.client, runRepo), "trunk");
    assert.equal(github.calls.length, 1);
  });
});

describe("dispatchRepository", () => {
  it("sends the event type and the payload as client_payload once", async () => {
    const github = fakeGitHub({ "POST /repos/acme/e2e/dispatches": { status: 204 } });
    await dispatchRepository(github.client, e2e, "issue-delivered", payload);
    assert.deepEqual(
      github.calls.map((call) => [call.method, call.path, call.body]),
      [
        [
          "POST",
          "/repos/acme/e2e/dispatches",
          { event_type: "issue-delivered", client_payload: payload },
        ],
      ],
    );
  });

  it("re-sends after a failure without reading first", async () => {
    const github = fakeGitHub({
      "POST /repos/acme/e2e/dispatches": sequence(failure(502), { status: 204 }),
    });
    await dispatchRepository(github.client, e2e, "issue-delivered", payload);
    assert.equal(github.calls.length, 2);
    assert.equal(github.waits.length, 1);
  });

  for (const [status, code] of [
    [500, "GITHUB_WRITE_UNCONFIRMED"],
    [422, "GITHUB_WRITE_REJECTED"],
  ] as const) {
    it(`gives up after the retries on ${status} as ${code}`, async () => {
      const github = fakeGitHub({ "POST /repos/acme/e2e/dispatches": failure(status) });
      const error = await rejection(
        dispatchRepository(github.client, e2e, "issue-delivered", payload),
      );
      assert.ok(error instanceof GitHubError);
      assert.equal(error.code, code);
      assert.match(error.message, /send issue-delivered to acme\/e2e/);
      assert.equal(github.calls.length, 4);
      assert.ok(github.log.every((line) => !line.includes("acme/app")));
    });
  }
});

const runs = "GET /repos/acme/runner/actions/runs";
const shared = ".github/workflows/nibfin-shared-runner.yml";

function workflowRun(id: number, status: string | null, attempt?: number) {
  return {
    id,
    display_title: `Nibfin · acme/app#1 · run ${id}`,
    path: shared,
    status,
    conclusion: status === "completed" ? "failure" : null,
    run_attempt: attempt,
    created_at: "2026-11-27T16:45:00Z",
  };
}

describe("readRunsSince", () => {
  it("lists every run since the time, in any status, over all pages", async () => {
    const items = Array.from({ length: 101 }, (_, index) =>
      workflowRun(index + 1, index % 2 === 0 ? "queued" : "completed", 2),
    );
    items[0].run_attempt = undefined;
    const github = fakeGitHub({ [runs]: paged(items, "workflow_runs") });
    const listed = await readRunsSince(github.client, runRepo, "2026-11-27T16:45:00Z");
    assert.equal(listed.length, 101);
    assert.deepEqual(listed[0], {
      id: 1,
      title: "Nibfin · acme/app#1 · run 1",
      path: shared,
      status: "queued",
      attempt: 1,
    });
    assert.equal(listed[1].attempt, 2);
    assert.equal(github.calls[0].query.get("created"), ">=2026-11-27T16:45:00Z");
    assert.equal(github.calls[0].query.get("status"), null);
  });

  it("fails when the runs cannot be listed", async () => {
    const github = fakeGitHub({ [runs]: failure(500) });
    const error = await rejection(readRunsSince(github.client, runRepo, "x"));
    assert.ok(error instanceof GitHubError);
    assert.equal(error.code, "GITHUB_READ_FAILED");
  });
});

describe("readRun", () => {
  it("reads one run with its conclusion, attempt and creation time", async () => {
    const github = fakeGitHub({
      [`${runs}/7`]: { data: workflowRun(7, "completed", 3) },
      [`${runs}/8`]: { data: workflowRun(8, "in_progress") },
    });
    assert.deepEqual(await readRun(github.client, runRepo, 7), {
      id: 7,
      title: "Nibfin · acme/app#1 · run 7",
      path: shared,
      status: "completed",
      attempt: 3,
      conclusion: "failure",
      createdAt: "2026-11-27T16:45:00Z",
    });
    assert.equal((await readRun(github.client, runRepo, 8)).attempt, 1);
  });
});
