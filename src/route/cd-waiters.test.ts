import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { verifyAfterMerge } from "../github/fake-github.test.ts";
import { leftoverNibfinRun } from "../github/fixtures.test.ts";
import {
  redMain,
  routeRun,
  sha,
  signalled,
  commit,
  repo,
} from "./fake-red-main.test.ts";
import { cdWaiters } from "./cd-waiters.ts";
import type { WorkerScope } from "./dispatch.ts";

const headsCalls = (red: Awaited<ReturnType<typeof redMain>>) =>
  red.world.issues.github.calls.filter((call) =>
    call.path.endsWith("/activity"),
  ).length;

describe("cdWaiters (#772)", () => {
  it("reads one head page on a green main and wakes nobody", async () => {
    const red = await redMain();
    red.addIssue(2);
    red.merge(5, "nibfin/issue-2", sha.m1, { CI: "success" });
    const result = await red.cli("--sha", sha.m1);
    assert.equal(result.code, 0);
    assert.deepEqual(result.dispatched, [signalled(2, sha.m1)]);
    assert.equal(headsCalls(red), 1);
    assert.match(result.out, /aaaa001: no Issue waits on it\n/);
  });

  it("wakes nobody for a push of no Issue that is not on the page", async () => {
    const red = await redMain();
    red.world.pushRuns.push({ ...leftoverNibfinRun(900, sha.m1), head_branch: "other" });
    const result = await red.cli("--sha", sha.m1);
    assert.equal(result.code, 0);
    assert.deepEqual(result.dispatched, []);
    assert.match(result.out, /belongs to no Issue; nothing to route\n/);
    assert.match(result.out, /not among the latest push heads of main; nothing to wake/);
  });

  it("wakes nobody while the head's CD is incomplete", async () => {
    const red = await redMain();
    red.push(commit("abcdef1"), { CI: null });
    const result = await red.cli("--sha", commit("abcdef1"));
    assert.deepEqual(result.dispatched, []);
    assert.match(result.out, /CD is not complete on main/);
    assert.equal(headsCalls(red), 0);
  });

  it("walks back over red heads to the first green one, skipping Issues", async () => {
    const red = await redMain();
    for (const number of [3, 4, 5, 6]) {
      red.addIssue(number);
    }
    red.issues.get(3)!.state = "closed";
    red.merge(60, "nibfin/issue-6", commit("bbbb001"), { CI: "failure" });
    red.push(commit("bbbb002"), { CI: "success" });
    red.merge(30, "nibfin/issue-3", commit("bbbb003"), { CI: "failure" });
    red.push(commit("bbbb004"), { CI: "failure" });
    red.merge(40, "nibfin/issue-4", commit("bbbb005"), { CI: "failure" });
    red.merge(41, "nibfin/issue-4-cd-1", commit("bbbb006"), { CI: "failure" });
    red.merge(50, "nibfin/issue-5", commit("bbbb007"), { CI: "success" });
    const result = await red.cli("--sha", commit("bbbb007"));
    const first = signalled(5, commit("bbbb007"));
    assert.deepEqual(result.dispatched, [first, routeRun(4)]);
    const waits = /acme\/app#4: its red merge 0*bbbb006 may wait on 0*bbbb007/;
    assert.match(result.out, waits);
    // The excluded Issue itself is skipped, and a newer green head wakes nobody.
    const own = await red.cli("--sha", commit("bbbb006"));
    assert.deepEqual(own.dispatched, [signalled(4, commit("bbbb006"))]);
  });

  it("wakes every Issue merged to a red head (#771 included)", async () => {
    const red = await redMain();
    for (const number of [7, 8, 9]) {
      red.addIssue(number);
    }
    red.merge(70, "nibfin/issue-7", commit("cccc001"), { CI: "failure" });
    // Issue 8's pull request merged to cccc001 without moving main (#771).
    red.world.pulls.push({
      number: 80,
      state: "closed",
      merged: true,
      head: "nibfin/issue-8",
      sha: "head-80",
      mergeSha: commit("cccc001"),
    });
    red.merge(90, "nibfin/issue-9", commit("cccc002"), { CI: "success" });
    const result = await red.cli("--sha", commit("cccc002"));
    const woken = [signalled(9, commit("cccc002")), routeRun(7), routeRun(8)];
    assert.deepEqual(result.dispatched, woken);
  });
});

describe("after-merge verification (#919)", () => {
  const line = '{ "verify": { "test": { "workflow": "test.yml" } } }';
  const head = commit("dddd001");

  it("wakes the verify job for the default branch head of a declared line",
    async () => {
      const red = await redMain();
      const { github } = red.world.issues;
      verifyAfterMerge(github, line);
      github.routes.set("GET /repos/acme/app/git/ref/heads/main",
        { data: { object: { sha: head } } });
      const result = await red.cli("--sha", head);
      assert.equal(result.code, 0);
      assert.match(result.out, /Sent acme\/app · verify to the Worker/);
      const older = await red.cli("--sha", commit("dddd000"));
      assert.deepEqual(older.dispatched, []);
      assert.match(older.out, /commits wake nothing under after-merge verification/);
    });

  it("wakes the verify job for a line whose stages are commands", async () => {
    const red = await redMain();
    const { github } = red.world.issues;
    verifyAfterMerge(github, '{ "verify": { "test": { "run": "npm test" } } }');
    github.routes.set("GET /repos/acme/app/git/ref/heads/main",
      { data: { object: { sha: head } } });
    const result = await red.cli("--sha", head);
    assert.equal(result.code, 0);
    assert.match(result.out, /Sent acme\/app · verify to the Worker/);
  });

  it("wakes nothing for a commit", async () => {
    const red = await redMain();
    verifyAfterMerge(red.world.issues.github);
    red.addIssue(2);
    red.merge(5, "nibfin/issue-2", sha.m1, { CI: "failure" });
    const result = await red.cli("--sha", sha.m1);
    assert.equal(result.code, 0);
    assert.deepEqual(result.dispatched, []);
    assert.match(result.out, /commits wake nothing under after-merge verification\n/);
    assert.equal(headsCalls(red), 0);
  });

  it("walks no waiters, also for a closed Issue's merge", async () => {
    const red = await redMain();
    const { github } = red.world.issues;
    verifyAfterMerge(github);
    const lines: string[] = [];
    const scope = {
      client: github.client,
      log: (line: string) => void lines.push(line),
    } as unknown as WorkerScope;
    assert.deepEqual(await cdWaiters(scope, repo, sha.m1, []), []);
    assert.match(lines[0], /after-merge verification; no Issue waits for CD/);
    assert.equal(headsCalls(red), 0);
  });

  it("fails a commit job whose mode cannot be read", async () => {
    const red = await redMain();
    verifyAfterMerge(red.world.issues.github, "[]");
    const result = await red.cli("--sha", sha.m1);
    assert.equal(result.code, 1);
    assert.deepEqual(result.dispatched, []);
    assert.match(result.out, /CONFIG_INVALID/);
  });
});
