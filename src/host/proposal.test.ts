// The Proposal an agent job gets: fetched at job start, written beside the checkout
// and mounted read-only; without it the job runs as before or not at all.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { agentJob, exists, harness, routeJob } from "./drive-host.test.ts";
import { jobId } from "./fixtures.test.ts";
import { WorkerCallError } from "./worker-api.ts";

const proposal = {
  project: { id: "11111111-2222-4333-8444-555555555555", name: "Plan" },
  version: 3,
  markdown: "## 1. Goals\n",
};
const refused = (code: string, status: number) =>
  new WorkerCallError(code, `Worker answered ${status} ${code}`, status);

describe("Host: a job's Proposal", () => {
  it("is written outside the checkout and mounted read-only", async () => {
    const h = await harness();
    h.proposals.push(proposal);
    const gate = h.gate("podman run");
    h.host.handle(agentJob);
    await gate.entered;
    const dir = join(h.dir, "jobs", jobId, "proposal");
    assert.equal(await readFile(join(dir, "proposal.md"), "utf8"), proposal.markdown);
    gate.release();
    await h.host.idle();
    const { args } = h.runs()[0];
    assert.ok(args.includes(`${dir}:/nibfin/proposal:ro,Z`));
    assert.ok(args.includes("NIBFIN_PROPOSAL_FILE=/nibfin/proposal/proposal.md"));
    assert.ok(args.includes("NIBFIN_PROPOSAL_VERSION=3"));
    assert.deepEqual(h.proposalCalls, [jobId]);
    assert.match(await h.log(jobId),
      /Proposal: project 11111111-2222-4333-8444-555555555555 version 3\n/);
    assert.equal(await exists(dir), false);
  });

  it("adds nothing without one, and a light job asks for none", async () => {
    const h = await harness();
    h.host.handle(agentJob);
    h.host.handle(routeJob);
    await h.host.idle();
    assert.deepEqual(h.proposalCalls, [jobId]);
    for (const { args } of h.runs()) {
      assert.doesNotMatch(args.join(" "), /proposal|PROPOSAL/);
    }
  });

  it("holds the job on a passing failure and reads again when it continues",
    async () => {
      const h = await harness();
      h.proposals.push(refused("GITHUB_UNAVAILABLE", 502), proposal);
      h.host.handle(agentJob);
      await h.host.idle();
      assert.equal(h.host.jobs()[0].code, "GITHUB_UNAVAILABLE");
      assert.equal(h.runs().length, 0);
      assert.deepEqual(h.done, []);
      h.host.continueHeld();
      await h.host.idle();
      assert.ok(h.runs()[0].args.includes("NIBFIN_PROPOSAL_VERSION=3"));
      assert.deepEqual(h.done, [[jobId, "success"]]);
    });

  it("holds the job on any other error, an uninstalled App included", async () => {
    for (const [error, code] of [
      [refused("APP_NOT_INSTALLED", 409), "APP_NOT_INSTALLED"],
      [new Error("offline"), "HOST_WORKER_UNREACHABLE"],
    ] as const) {
      const h = await harness();
      h.proposals.push(error);
      h.host.handle(agentJob);
      await h.host.idle();
      assert.equal(h.host.jobs()[0].code, code);
      assert.equal(h.runs().length, 0);
      assert.deepEqual(h.done, []);
    }
  });

  it("drops a job taken back and stops the link on a refused key", async () => {
    for (const [code, keys] of [
      ["JOB_NOT_YOURS", 0],
      ["HOST_NOT_ALLOWED", 0],
      ["HOST_KEY_INVALID", 1],
    ] as const) {
      const h = await harness();
      h.proposals.push(refused(code, 403));
      h.host.handle(agentJob);
      await h.host.idle();
      assert.deepEqual(h.host.jobs(), []);
      assert.deepEqual(h.done, []);
      assert.deepEqual(h.reports, []);
      assert.equal(h.runs().length, 0);
      assert.equal(h.keyRefused(), keys);
    }
  });

  it("runs nothing for a job stopped while it is read", async () => {
    const h = await harness();
    const gate = h.gate("proposal");
    h.proposals.push(proposal);
    h.host.handle(agentJob);
    await gate.entered;
    await h.host.stop(jobId);
    gate.release();
    await h.host.idle();
    assert.equal(h.runs().length, 0);
    assert.deepEqual(h.host.jobs(), []);
  });
});
