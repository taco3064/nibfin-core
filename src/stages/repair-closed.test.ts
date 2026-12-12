import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { rejection } from "../github/fake-github.test.ts";
import { guardIssue, IssueClosedError } from "../github/index.ts";
import { AgentError } from "../agent/index.ts";
import { fakeIssue, fakeIssues } from "./fake-job.test.ts";
import { requestPerson } from "./pending.ts";
import { readRepairNeed, type RepairClock, runRepair } from "./repair.ts";

const issue = { owner: "acme", repo: "app", number: 1 };

describe("runRepair waiting on an Issue that is then closed", () => {
  it("releases nothing and ends with ISSUE_CLOSED", async () => {
    const issues = fakeIssues(fakeIssue({ labels: ["scope"] }));
    const limit = new AgentError("AGENT_USAGE_LIMIT", "limit", {
      usageLimitReset: "2026-11-27T12:05:00Z",
    });
    const run = "https://example.test/runs/900";
    await requestPerson(issues.github.client, issue, limit, run);
    const client = await guardIssue(issues.github.client, issue);
    const need = await readRepairNeed(client, issue);
    let slept = 0;
    const clock: RepairClock = {
      now: () => Date.parse("2026-11-27T12:00:00Z"),
      sleep: () => {
        slept++;
        issues.main.state = "closed";
        return Promise.resolve();
      },
      jobStart: Date.parse("2026-11-27T12:00:00Z"),
    };
    const unused = () => assert.fail("the wait needs no dispatch");
    const dispatcher = { plan: unused, dispatch: unused };
    const repair = runRepair(client, issue, need!, clock, () => {}, dispatcher);
    assert.ok((await rejection(repair)) instanceof IssueClosedError);
    assert.equal(slept, 1);
    assert.ok(issues.main.labels.includes("pending"));
  });
});
