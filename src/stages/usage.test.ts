import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { AgentError } from "../agent/index.ts";
import type { RunUsage } from "../agent/index.ts";
import { rejection } from "../github/fake-github.test.ts";
import { prepareStageJob, runStageAgent, type StageJob } from "./agent.ts";
import {
  fakeDeps,
  fakeIssue,
  fakeIssues,
  type FakeIssues,
  jobContext,
  makeCommittedWorkspace,
  seedComment,
} from "./fake-job.test.ts";
import { workerRoute } from "./fake-worker.test.ts";
import { trackProgress } from "./progress.ts";
import type { StageRole } from "./prompt.ts";
import { checkResult, type ResultDefinition, text } from "./result.ts";
import { readUsageSummary, recordRunUsage } from "./usage.ts";

const result: ResultDefinition<"done"> = {
  outcomes: { done: { required: ["summary"] } },
  fields: { summary: text("What was done.") },
  note: "Say done.",
};
const role: StageRole = {
  name: "deliver-writer",
  title: "Writer",
  skill: "accept",
  work: "accept",
  readOnly: false,
  result,
};
const finished = { outcome: "done", summary: "Finished." };
const check = (value: unknown) => checkResult(result, value);
const issueRef = { owner: "acme", repo: "app", number: 1 };
const jobA = "11111111-1111-4111-8111-111111111111";
const jobB = "22222222-2222-4222-8222-222222222222";

let workspace: string;
before(async () => {
  workspace = await makeCommittedWorkspace("stage-usage-");
});

const usageOf = (model: string, output: number, partial = false): RunUsage => ({
  models: [{ model, uncachedInput: 10, cacheRead: 20, output }],
  partial,
});

async function stageJob(
  issues: FakeIssues,
  id = jobA,
  stage = "deliver",
  provider: "claude" | "scripted" = "claude",
) {
  const fake = fakeDeps([]);
  const context = {
    ...jobContext(workspace, undefined, provider),
    route: workerRoute({ id, stage }),
  };
  const job = await prepareStageJob(context, issues.github.client, fake.deps, [
    "accept",
  ]);
  return { job, fake };
}

/** Each run of `role` returns the next reply, or throws it. */
function replies(
  job: StageJob,
  list: Array<Error | { usage: RunUsage; structured: unknown; session?: string }>,
) {
  const seen: Array<RunUsage | undefined> = [];
  job.deps.runAgent = async (options) => {
    await options.beforeStart?.();
    seen.push(options.previousUsage);
    const next = list.shift()!;
    if (next instanceof Error) {
      throw next;
    }
    return { exitCode: 0, finalMessage: "", session: "s-1", ...next };
  };
  return seen;
}

const run = (job: StageJob) => runStageAgent(job, role, [], finished, check);

const comments = (issues: FakeIssues) => issues.marked("usage");
const body = (issues: FakeIssues) => comments(issues)[0].body;

const row = (issues: FakeIssues, label: string) =>
  body(issues)
    .split("\n")
    .find((line) => line.startsWith(`| ${label}`));

describe("the usage comment", () => {
  it("counts a run and its same-session retry in one comment", async () => {
    const issues = fakeIssues(fakeIssue());
    const { job } = await stageJob(issues);
    const first = usageOf("claude-opus", 5);
    const seen = replies(job, [
      { usage: first, structured: undefined },
      { usage: usageOf("claude-haiku", 7), structured: finished },
    ]);
    await run(job);
    assert.deepEqual(seen, [undefined, first]);
    assert.equal(comments(issues).length, 1);
    assert.equal(
      row(issues, "Deliver"),
      "| Deliver | 2 | 20 | 40 | — | 12 | 10 | 20 | — | 7 | " +
        "`claude` `claude-opus`, `claude` `claude-haiku` |",
    );
    assert.match(row(issues, "**Total**")!, /^\| \*\*Total\*\* \| 2 \| 20 \| 40 \|/);
  });

  it("counts a job run again as a retry, and keeps earlier codex rows", async () => {
    const issues = fakeIssues(fakeIssue());
    // A run of an earlier Codex-era Job is in the comment already; it stays as it is.
    const earlier = await stageJob(issues, jobB, "review");
    await recordRunUsage(earlier.job, {
      role: "review-writer",
      session: "t-1",
      turn: 1,
      provider: "codex",
      usage: usageOf("m", 1, true),
    });
    for (const session of ["s-1", "s-2"]) {
      const { job } = await stageJob(issues, jobA, "deliver");
      replies(job, [{ usage: usageOf("m", 1), structured: finished, session }]);
      await run(job);
    }
    assert.match(row(issues, "Deliver")!, /^\| Deliver \| 2 \| 20 .*\| 10 \| 20 \| —/);
    assert.match(
      row(issues, "Review")!,
      /^\| Review \(incomplete\) \| 1 \| 10 \| 20 \| — \| 1 \| 0 \| 0 \| 0 \| 0 \|/,
    );
    assert.match(row(issues, "**Total**")!, /\| `codex` `m`, `claude` `m` \|$/);
    assert.match(body(issues), /\(incomplete\): a run ended without a final report/);
  });

  it("lists the stages in their order, others last", async () => {
    const issues = fakeIssues(fakeIssue());
    for (const [n, stage] of ["repair", "route", "scope"].entries()) {
      const id = jobA.replace("1111-4111", `${n}000-4111`);
      const { job } = await stageJob(issues, id, stage);
      replies(job, [{ usage: usageOf("m", 1), structured: finished }]);
      await run(job);
    }
    const labels = body(issues)
      .split("\n")
      .filter((line) => /^\| [RS]/.test(line))
      .map((line) => line.split(" ")[1]);
    assert.deepEqual(labels, ["Stage", "Scope", "Repair", "Route"]);
  });

  it("does not count a run twice when its record is written again", async () => {
    const issues = fakeIssues(fakeIssue());
    const { job } = await stageJob(issues);
    const finishedRun = {
      role: "deliver-writer",
      session: "s-1",
      turn: 1,
      provider: "claude",
      usage: usageOf("m", 1),
    };
    await recordRunUsage(job, finishedRun);
    const written = body(issues);
    await recordRunUsage(job, finishedRun);
    assert.equal(body(issues), written);
  });

  it("records a failed run and a usage-limit stop", async () => {
    const issues = fakeIssues(fakeIssue());
    const { job } = await stageJob(issues);
    for (const code of ["AGENT_RUN_FAILED", "AGENT_USAGE_LIMIT"] as const) {
      const error = new AgentError(code, code, { usage: usageOf("m", 3, true) });
      replies(job, [error]);
      assert.equal(await rejection(run(job)), error);
    }
    assert.match(row(issues, "Deliver")!, /^\| Deliver \(incomplete\) \| 2 \| 20 \|/);
  });

  it("records nothing for a run that never started", async () => {
    const issues = fakeIssues(fakeIssue());
    const { job } = await stageJob(issues);
    const details = {};
    replies(job, [new AgentError("AGENT_CONFIG_INVALID", "bad", details)]);
    await rejection(run(job));
    assert.deepEqual(comments(issues), []);
  });

  it("records scripted runs, failed ones too, with zero tokens", async () => {
    const issues = fakeIssues(fakeIssue());
    const { job } = await stageJob(issues, jobA, "deliver", "scripted");
    job.deps.runScripted = () =>
      Promise.resolve({
        finalMessage: "",
        structured: finished,
        session: "scripted",
        usage: {
          models: [
            {
              model: "scripted",
              uncachedInput: 0,
              cacheRead: 0,
              cacheWrite: 0,
              output: 0,
            },
          ],
          partial: false,
        },
      });
    await run(job);
    await run(job);
    job.deps.runScripted = () =>
      Promise.reject(new AgentError("AGENT_RUN_FAILED", "scripted", {}));
    await rejection(run(job));
    assert.equal(
      row(issues, "Deliver"),
      "| Deliver | 3 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | `scripted` `scripted` |",
    );
  });

  it("only logs a failed write, which is not progress", async () => {
    const issues = fakeIssues(fakeIssue());
    const progress = trackProgress(issues.github.client);
    const { job, fake } = await stageJob(issues);
    const tracked = { ...job, client: progress.client };
    replies(tracked, [{ usage: usageOf("m", 1), structured: finished }]);
    assert.deepEqual(await run(tracked), finished);
    assert.equal(comments(issues).length, 1);
    assert.equal(progress.progressed, false);

    const refused = fakeIssues(fakeIssue());
    refused.github.routes.set("POST /repos/acme/app/issues/1/comments", () => ({
      status: 422,
      data: { message: "Validation Failed" },
    }));
    const other = await stageJob(refused);
    replies(other.job, [{ usage: usageOf("m", 1), structured: finished }]);
    assert.deepEqual(await run(other.job), finished);
    assert.deepEqual(refused.main.labels, ["scope"]);
    assert.match(other.fake.logs.join("\n"), /Could not record the run's token usage/);
    assert.doesNotMatch(fake.logs.join("\n"), /Could not record/);
  });

  it("leaves a record it cannot read as it is", async () => {
    for (const record of ["", "\n\n<!-- usage-data:bm90IGpzb24 -->",
      `\n\n<!-- usage-data:${Buffer.from("[{}]").toString("base64url")} -->`]) {
      const issues = fakeIssues(fakeIssue());
      const edited = `<!-- nibfin:usage -->\nEdited.${record}`;
      seedComment(issues, issues.main, edited);
      const { job, fake } = await stageJob(issues);
      replies(job, [{ usage: usageOf("m", 1), structured: finished }]);
      await run(job);
      assert.equal(body(issues), edited);
      assert.match(fake.logs.join("\n"), /cannot be read; it is left as it is/);
      const logs: string[] = [];
      const summary = await readUsageSummary(
        issues.github.client,
        issueRef,
        (line) => logs.push(line),
      );
      assert.equal(summary, "### Token usage\n\nNo agent run was recorded.");
      assert.equal(logs.length, 1);
    }
  });
});
