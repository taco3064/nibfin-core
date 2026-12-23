// The cause code Core leaves in the job's `out` directory, the result it gives the
// job, and the Issue read that stands in for it when there is none.
import assert from "node:assert/strict";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { makeTempDir } from "../agent/fake-cli.test.ts";
import { agentJob, harness, unread } from "./drive-host.test.ts";
import { jobId } from "./fixtures.test.ts";
import { readReportedCause, resultFile } from "./job-result.ts";
import type { HostJob } from "./job.ts";
import { exitOutcome } from "./outcome.ts";

type Harness = Awaited<ReturnType<typeof harness>>;

async function leave(jobDir: string, text: string) {
  await mkdir(join(jobDir, "out"), { recursive: true });
  await writeFile(join(jobDir, "out", resultFile), text);
}

describe("readReportedCause", () => {
  const read = async (text: string) => {
    const dir = await makeTempDir("job-result-");
    await leave(dir, text);
    return readReportedCause(dir);
  };

  it("reads Core's code", async () => {
    assert.equal(await read('{"code":"STAGE_BLOCKED"}\n'), "STAGE_BLOCKED");
  });

  it("takes anything else for no cause", async () => {
    for (const text of [
      "not json", "null", "{}", '{"code":1}', '{"code":"lower"}',
      `{"code":"${"A".repeat(65)}"}`,
      `{"code":"A","pad":"${"x".repeat(5000)}"}`,
    ]) {
      assert.equal(await read(text), undefined, text.slice(0, 40));
    }
    assert.equal(await readReportedCause(await makeTempDir("job-result-")), undefined);
  });

  it("follows no symbolic link", async () => {
    const dir = await makeTempDir("job-result-");
    await mkdir(join(dir, "out"));
    await writeFile(join(dir, "elsewhere"), '{"code":"STAGE_BLOCKED"}');
    await symlink(join(dir, "elsewhere"), join(dir, "out", resultFile));
    assert.equal(await readReportedCause(dir), undefined);
  });
});

describe("exitOutcome with a reported cause", () => {
  it("takes Core's code as the result", () => {
    const outcome = exitOutcome(1, "shape", "CONFIG_INVALID");
    assert.equal(outcome.result, "CONFIG_INVALID");
    assert.equal(outcome.failed, true);
    assert.equal(outcome.reported, true);
    assert.equal((outcome.cause as { code?: string }).code, "CONFIG_INVALID");
    assert.match(outcome.cause!.message, /`shape` Job failed.*Job log/);
  });

  it("does not take ISSUE_CLOSED for a failure, whatever the exit code", () => {
    for (const code of [1, 137]) {
      const outcome = exitOutcome(code, "shape", "ISSUE_CLOSED");
      assert.deepEqual([outcome.result, outcome.failed], ["ISSUE_CLOSED", false]);
    }
  });

  it("takes 137 for memory only on an OOM kill or an unreadable state", () => {
    for (const oom of [true, undefined]) {
      assert.equal(exitOutcome(137, "shape", undefined, oom).result,
        "JOB_MEMORY_EXHAUSTED");
    }
    const stopped = exitOutcome(137, "shape", undefined, false);
    assert.deepEqual([stopped.result, stopped.failed, stopped.exit],
      ["JOB_FAILED", true, 137]);
    const reported = exitOutcome(137, "shape", "STAGE_BLOCKED", false);
    assert.equal(reported.result, "STAGE_BLOCKED");
    for (const oom of [true, false]) {
      assert.equal(exitOutcome(137, "shape", "ISSUE_CLOSED", oom).result, "ISSUE_CLOSED");
    }
  });

  it("keeps success and the memory budget's code", () => {
    assert.equal(exitOutcome(0, "shape", "ISSUE_CLOSED").result, "success");
    const exhausted = exitOutcome(137, "shape", "STAGE_BLOCKED");
    assert.equal(exhausted.result, "JOB_MEMORY_EXHAUSTED");
    assert.equal(exitOutcome(1, "shape").reported, false);
  });
});

/** Runs `job` to a failed exit, with `text` left in its result file when given. */
async function run(h: Harness, job: HostJob, text?: string) {
  h.world.exitCode = 1;
  const waiting = h.gate("podman wait");
  h.host.handle(job);
  await waiting.entered;
  if (text !== undefined) {
    await leave(join(h.dir, "jobs", jobId), text);
  }
  waiting.release();
  await h.host.idle();
}

const closed = { status: 200, data: { state: "closed" } };
const finishJob: HostJob = {
  ...agentJob, stage: "finish", provider: undefined, reason: undefined,
};

describe("Host: the result of a failed job", () => {
  it("records and reports the code Core reported, reading no state", async () => {
    const h = await harness();
    h.setIssueAnswer(closed);
    await run(h, agentJob, '{"code":"STAGE_BLOCKED"}');
    assert.deepEqual(h.done, [[jobId, "STAGE_BLOCKED"]]);
    assert.equal((h.reports[0][3] as { code: string }).code, "STAGE_BLOCKED");
    assert.deepEqual(h.issueReads, []);
  });

  it("reports nothing for ISSUE_CLOSED", async () => {
    const h = await harness();
    await run(h, agentJob, '{"code":"ISSUE_CLOSED"}');
    assert.deepEqual(h.done, [[jobId, "ISSUE_CLOSED"]]);
    assert.deepEqual(h.reports, []);
    assert.deepEqual(h.issueReads, []);
  });

  it("reads the code of an exited container it finds", async () => {
    const h = await harness();
    h.world.containers.set(`nibfin-job-${jobId}`, { running: false, exitCode: 1 });
    await leave(join(h.dir, "jobs", jobId), '{"code":"CONFIG_INVALID"}');
    h.host.handle(agentJob);
    await h.host.idle();
    assert.deepEqual(h.done, [[jobId, "CONFIG_INVALID"]]);
  });

  for (const stage of ["scope", "shape", "deliver", "review", "repair"] as const) {
    it(`writes nothing for a ${stage} job without a cause on a closed Issue`,
      async () => {
        const h = await harness();
        h.setIssueAnswer(closed);
        await run(h, { ...agentJob, stage, reason: undefined });
        assert.deepEqual(h.done, [[jobId, "ISSUE_CLOSED"]]);
        assert.deepEqual(h.reports, []);
        assert.equal(h.issueReads.length, 1);
        const log = await h.log(jobId);
        assert.match(log, /JOB_FAILED\n.*The Issue was closed while the job ran/);
      });
  }

  it("keeps the host's own cause in the log of a closed Issue's job", async () => {
    const h = await harness();
    h.world.pullFailures = 4;
    h.setIssueAnswer(closed);
    h.host.handle(agentJob);
    await h.host.idle();
    assert.deepEqual(h.done, [[jobId, "ISSUE_CLOSED"]]);
    assert.match(await h.log(jobId), /STAGE_IMAGE_PULL_FAILED: /);
  });

  it("reports a finish job without a cause as before", async () => {
    const h = await harness();
    h.setIssueAnswer(closed);
    await run(h, finishJob);
    assert.deepEqual(h.done, [[jobId, "JOB_FAILED"]]);
    assert.equal(h.reports.length, 1);
    assert.deepEqual(h.issueReads, []);
  });

  it("holds the job when the state cannot be read", async () => {
    const h = await harness();
    h.setIssueAnswer(unread());
    await run(h, agentJob);
    assert.equal(h.host.jobs()[0].code, "GITHUB_READ_FAILED");
    assert.deepEqual(h.reports, []);
    h.setIssueAnswer(closed);
    h.host.continueHeld();
    await h.host.idle();
    assert.deepEqual(h.done, [[jobId, "ISSUE_CLOSED"]]);
  });
});
