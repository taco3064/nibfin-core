// The repair stage's advice for a stop that `.nibfin/Containerfile` causes.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { AgentError } from "../agent/errors.ts";
import { ConfigError } from "../config/errors.ts";
import { StageError } from "./errors.ts";
import { type FakeIssues, fakeIssue, fakeIssues } from "./fake-job.test.ts";
import { requestPerson } from "./pending.ts";
import { type RepairDispatcher, runRepair, readRepairNeed, systemClock }
  from "./repair.ts";

const issue = { owner: "acme", repo: "app", number: 1 };

async function stopOn(issues: FakeIssues, error: unknown, run: number) {
  const url = `https://example.test/runs/${run}`;
  await requestPerson(issues.github.client, issue, error, url);
}

/** Runs the repair stage and returns the record it wrote; it never asks the agent. */
async function advised(issues: FakeIssues): Promise<string> {
  const need = await readRepairNeed(issues.github.client, issue);
  const dispatcher: RepairDispatcher = {
    plan: () => assert.fail("the repair agent is not asked"),
    dispatch: () => assert.fail("the repair agent is not asked"),
  };
  const outcome = await runRepair(
    issues.github.client, issue, need!, systemClock, () => {}, dispatcher);
  assert.equal(outcome, "advised");
  assert.ok(issues.main.labels.includes("pending"));
  return issues.marked("repair")[0].body;
}

describe("the repair stage and .nibfin/Containerfile", () => {
  it("advises a person on a project image that failed, twice alike", async () => {
    const error = new StageError("STAGE_IMAGE_BUILD_FAILED", "build: exit code 1");
    const issues = fakeIssues(fakeIssue({ labels: ["scope"] }));
    await stopOn(issues, error, 900);
    const first = await advised(issues);
    assert.match(first, /- Category: F, operation or manual action\n/);
    assert.match(first, /could not be built\./);
    assert.match(first, /gh nibfin resume 1/);
    assert.match(first, /build: exit code 1\n```/);
    await stopOn(issues, error, 901);
    assert.match(await advised(issues), /could not be built/);
  });

  it("names the Containerfile when that is the invalid file", async () => {
    const message =
      ".nibfin/Containerfile is invalid:\n- line 2: COPY is not allowed";
    const issues = fakeIssues(fakeIssue({ labels: ["scope"] }));
    await stopOn(issues, new ConfigError("CONFIG_INVALID", message), 900);
    const body = await advised(issues);
    assert.match(body, /- Reason: `\.nibfin\/Containerfile` is invalid,/);
    assert.match(body, /- Advice: Fix `\.nibfin\/Containerfile` on the default/);
  });
});

describe("the repair stage and the login protection", () => {
  it("advises a person when a station cannot start it, twice alike", async () => {
    const error = new AgentError(
      "AGENT_LOGIN_PROTECTION_FAILED", "failed step: a test", {});
    const issues = fakeIssues(fakeIssue({ labels: ["scope"] }));
    await stopOn(issues, error, 900);
    const first = await advised(issues);
    assert.match(first, /- Category: F, operation or manual action\n/);
    assert.match(first, /could not start the protection of the Claude login/);
    assert.match(first, /Update Podman .*`gh nibfin resume 1`\./);
    assert.match(first, /failed step: a test\n```/);
    await stopOn(issues, error, 901);
    assert.match(await advised(issues), /could not start the protection/);
  });
});
