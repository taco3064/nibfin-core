import assert from "node:assert/strict";
import { test } from "node:test";
import { fakeGitHub, repo } from "./fake-github.test.ts";
import { cancelWorkflowRun, readWorkflowRun } from "./verification.ts";

const run = "/repos/acme/app/actions/runs/7";

test("reads a run without an attempt number as its first attempt", async () => {
  const github = fakeGitHub();
  github.routes.set(`GET ${run}`, { data: { status: "queued" } });
  assert.equal((await readWorkflowRun(github.client, repo, 7)).attempt, 1);
});

test("cancels a run by force when asked to", async () => {
  const github = fakeGitHub();
  github.routes.set(`GET ${run}`, { data: { status: "in_progress" } });
  github.routes.set(`POST ${run}/force-cancel`, { status: 202, data: {} });
  await cancelWorkflowRun(github.client, repo, 7, { force: true });
  assert.deepEqual(github.writes().map((c) => c.path), [`${run}/force-cancel`]);
});
