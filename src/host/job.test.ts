import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { jobId } from "./fixtures.test.ts";
import { InvalidJob, isJobId, jobReference, parseJob } from "./job.ts";
const sha = "a".repeat(40);

const base = {
  type: "job",
  id: jobId,
  repo: "octo/app",
  issue: 7,
  stage: "deliver",
  provider: "claude",
  writers: ["octo", "nibfin-app[bot]"],
  unconditional: false,
};

function invalid(message: Record<string, unknown>, pattern: RegExp, id?: string) {
  assert.throws(
    () => parseJob(message),
    (error: unknown) =>
      error instanceof InvalidJob && pattern.test(error.message) && error.id === id &&
      error.code === "JOB_INVALID",
  );
}

describe("parseJob", () => {
  it("keeps only the known fields", () => {
    assert.deepEqual(
      parseJob({ ...base, reason: "review", assignee: 5, extra: "x" }),
      {
        id: jobId,
        repo: "octo/app",
        issue: 7,
        stage: "deliver",
        reason: "review",
        provider: "claude",
        assignee: 5,
        writers: ["octo", "nibfin-app[bot]"],
        unconditional: false,
      },
    );
  });

  it("takes a route job of a commit and a null Assignee", () => {
    assert.deepEqual(
      parseJob({
        ...base,
        issue: undefined,
        provider: undefined,
        sha,
        stage: "route",
        assignee: null,
        unconditional: true,
      }),
      {
        id: jobId,
        repo: "octo/app",
        sha,
        stage: "route",
        assignee: null,
        writers: ["octo", "nibfin-app[bot]"],
        unconditional: true,
      },
    );
  });

  it("takes a verify job that names neither an Issue nor a commit", () => {
    const verify = {
      ...base, issue: undefined, provider: undefined, stage: "verify",
    };
    assert.deepEqual(parseJob(verify), {
      id: jobId,
      repo: "octo/app",
      stage: "verify",
      writers: ["octo", "nibfin-app[bot]"],
      unconditional: false,
    });
    invalid({ ...verify, issue: 7 }, /verify job names no/, jobId);
    invalid({ ...verify, sha }, /verify job names no/, jobId);
  });

  it("refuses malformed fields, naming the id once it is valid", () => {
    invalid({ ...base, id: "../x" }, /not a UUID/);
    invalid({ ...base, repo: "octo" }, /repo/, jobId);
    invalid({ ...base, repo: 5 }, /repo/, jobId);
    invalid({ ...base, stage: "deploy" }, /stage/, jobId);
    invalid({ ...base, issue: 0 }, /neither/, jobId);
    invalid({ ...base, sha }, /neither/, jobId);
    invalid({ ...base, issue: undefined, sha: "xyz" }, /neither/, jobId);
    invalid({ ...base, issue: undefined, sha }, /only a route/, jobId);
    invalid({ ...base, reason: "--x" }, /reason/, jobId);
    invalid({ ...base, provider: "Claude" }, /provider/, jobId);
    invalid({ ...base, provider: 1 }, /provider/, jobId);
    invalid({ ...base, assignee: -1 }, /assignee/, jobId);
    invalid({ ...base, writers: "octo" }, /writers/, jobId);
    invalid({ ...base, writers: ["-x"] }, /writers/, jobId);
    invalid({ ...base, writers: Array(101).fill("a") }, /writers/, jobId);
    invalid({ ...base, unconditional: "yes" }, /unconditional/, jobId);
  });
});

describe("job ids", () => {
  it("takes only a lower-case UUID", () => {
    assert.equal(isJobId(jobId), true);
    assert.equal(isJobId(jobId.toUpperCase()), false);
    assert.equal(isJobId(1), false);
  });

  it("names the job in a failure comment", () => {
    assert.equal(jobReference(jobId), `job ${jobId}`);
  });
});
