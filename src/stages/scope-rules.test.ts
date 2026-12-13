// The Scope stage's check of the `Proposal rules:` line of a new Issue.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { rejection } from "../github/fake-github.test.ts";
import { StageError } from "./errors.ts";
import { agentResult, jobContext } from "./fake-job.test.ts";
import {
  feasible,
  newIssue,
  planReady,
  requestUrl,
  setup,
  workspace,
} from "./fake-scope.test.ts";
import { ResultCheckError } from "./result.ts";
import { parsePlanResult, type PlanContext } from "./scope-roles.ts";
import { proposalRules } from "./scope-rules.ts";
import { runScopeStage } from "./scope.ts";

const reuseUrl = "https://github.com/acme/app/issues/7";
const unreadable = { unchecked: "the Proposal file could not be read" };

let directory: string;
before(async () => {
  await mkdir(".test-tmp", { recursive: true });
  directory = await mkdtemp(join(".test-tmp", "scope-rules-"));
});
after(async () => {
  await rm(directory, { recursive: true, force: true });
});

async function proposal(text: string) {
  const file = join(directory, "proposal.md");
  await writeFile(file, text);
  return proposalRules({ file, version: 1 });
}

const markdown = "## 1. Rules\n\nAbout them.\n\n- R1.1 Kept.\n- R1.2 (deleted) Gone.\n";

describe("proposalRules", () => {
  it("reads the rules of the file, deleted ones included", async () => {
    const found = await proposal(markdown);
    assert.deepEqual([...found.rules!], [
      ["R1.1", { deleted: false }],
      ["R1.2", { deleted: true }],
    ]);
  });

  it("says why the ids cannot be checked", async () => {
    assert.match((await proposalRules(undefined)).unchecked!, /no Nibfin project/);
    assert.deepEqual(
      await proposalRules({ file: join(directory, "none.md"), version: 1 }),
      unreadable);
    assert.deepEqual(await proposal("not a Proposal"), unreadable);
  });
});

describe("parsePlanResult rules lines", () => {
  const plan = (rules: PlanContext["rules"], line: string, entry?: object) =>
    parsePlanResult(
      {
        outcome: "PLAN_READY",
        deduplication: "verified",
        report: "r",
        issues: [entry ?? {
          key: "a",
          repository: "acme/app",
          title: "A",
          body: `Do it.\n${line}\nOrigin: ${requestUrl}`,
        }],
      },
      {
        requestUrl,
        repositories: new Set(["acme/app"]),
        originUrls: new Set([reuseUrl]),
        rules,
      },
    );

  const refused = (run: () => unknown, pattern: RegExp) =>
    assert.throws(run, (error: unknown) =>
      error instanceof ResultCheckError && pattern.test(error.reason));

  it("refuses a missing, malformed or unknown line, naming the Issue", async () => {
    const rules = await proposal(markdown);
    assert.equal(plan(rules, "Proposal rules: R1.1").outcome, "PLAN_READY");
    refused(() => plan(rules, ""), /issue "a": the body lacks the line/);
    refused(() => plan(rules, "Proposal rules: R1"), /issue "a": .*malformed/);
    refused(() => plan(rules, "Proposal rules: R3.1"), /R3\.1, which .* not have/);
    refused(() => plan(rules, "Proposal rules: R1.2"), /marks as deleted/);
  });

  it("checks only the format without the rules", () => {
    const rules = { unchecked: "why" };
    assert.equal(plan(rules, "Proposal rules: R9.9").outcome, "PLAN_READY");
    refused(() => plan(rules, ""), /lacks the line/);
  });

  it("does not check a reused Issue", () => {
    const entry = { key: "a", reuse: reuseUrl };
    assert.equal(plan({ unchecked: "why" }, "", entry).outcome, "PLAN_READY");
  });
});

describe("runScopeStage rules lines", () => {
  it("checks the ids against the Job's Proposal", async () => {
    const file = join(directory, "stage.md");
    await writeFile(file, "## 1. Rules\n\n- R1.1 Kept.\n");
    const unknown = agentResult({
      outcome: "PLAN_READY",
      deduplication: "verified",
      report: "r",
      issues: [{ ...newIssue, body: newIssue.body.replace("none", "R2.2") }],
    });
    const t = setup([feasible, unknown, planReady()]);
    t.context.proposal = { file, version: 1 };
    assert.equal(await t.run(), 0);
    assert.match(t.fake.runs[2].prompt, /issue "parser": .*R2\.2, which/);
    assert.equal(t.published[0].plan.rulesNote, undefined);
    assert.ok(!t.fake.logs.some((line) => line.startsWith("Proposal rule ids")));
  });

  it("logs that ids were not checked", async () => {
    const t = setup([feasible, planReady()]);
    assert.equal(await t.run(), 0);
    assert.ok(t.fake.logs.includes("Proposal rule ids not checked: " +
      "the repository belongs to no Nibfin project with a Proposal"));
  });

  it("leaves a rules line the request body has for the check to judge", async () => {
    const scripted = (body: string) => {
      const t = setup([], { body });
      const context = jobContext(workspace, undefined, "scripted");
      return { ...t, run: () => runScopeStage(context, t.issues.github.client, t.deps) };
    };
    const t = scripted("Proposal rules: R1.1");
    assert.equal(await t.run(), 0);
    const [issue] = t.published[0].plan.issues;
    assert.ok("body" in issue);
    assert.equal(issue.body, `Proposal rules: R1.1\n\nOrigin: ${requestUrl}`);
    const u = scripted("Proposal rules: R1");
    assert.ok(await rejection(u.run()) instanceof StageError);
    assert.equal(u.published.length, 0);
  });
});
