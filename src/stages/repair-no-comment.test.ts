// The repair record of a stop that no Nibfin comment explains.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fakeIssue, fakeIssues } from "./fake-job.test.ts";
import { readRepairNeed, runRepair, systemClock } from "./repair.ts";

const issue = { owner: "acme", repo: "app", number: 1 };

describe("runRepair on a stop without a current comment", () => {
  it("names no comment to read and says how Nibfin goes on", async () => {
    const issues = fakeIssues(fakeIssue({ labels: ["scope", "pending"] }));
    const need = await readRepairNeed(issues.github.client, issue);
    const unused = () => assert.fail("no dispatch is needed");
    const dispatcher = { plan: unused, dispatch: unused };
    const outcome = await runRepair(
      issues.github.client, issue, need!, systemClock, () => {}, dispatcher);
    assert.equal(outcome, "advised");
    const [record] = issues.marked("repair");
    assert.ok(record.body.includes(
      "- Advice: There is no comment to read for this stop. When you want Nibfin to " +
      "go on, remove the `pending` label or run `gh nibfin resume 1`."));
    assert.doesNotMatch(record.body, /latest Nibfin comment/);
    assert.ok(issues.main.labels.includes("pending"));
  });
});
