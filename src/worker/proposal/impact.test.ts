// The judging, storing form and paging of the impact of a change on a project's
// repositories.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  impactNeeded,
  impactOf,
  impactPage,
  judgeImpact,
  refusals,
} from "./impact.ts";
import type { Project } from "./store.ts";

const repos = [{ id: 1, name: "o/a" }, { id: 2, name: "o/b" }];
const difference = {
  added: ["R1.3"],
  changed: ["R1.1"],
  deleted: ["R1.2"],
  sections: [],
};
const entry = (rules: string[], names: string[], reason = "Because.") =>
  ({ rules, repos: names, change: true, reason });

const project = (latest: number, count: number): Project => ({
  id: "p",
  name: "Plan",
  repos: repos.slice(0, count),
  createdBy: "ann",
  at: 0,
  latest,
});

describe("when an impact is needed", () => {
  it("needs a later version of two repositories that changes a rule", () => {
    assert.equal(impactNeeded(project(1, 2), difference), true);
    assert.equal(impactNeeded(project(0, 2), difference), false);
    assert.equal(impactNeeded(project(1, 1), difference), false);
    const none = { added: [], changed: [], deleted: [], sections: [] };
    assert.equal(impactNeeded(project(1, 2), none), false);
  });
});

describe("judging an impact", () => {
  it("lists the rules, repositories and all pairs missing without an impact", () => {
    const found = judgeImpact(undefined, difference, repos);
    assert.deepEqual(found.rules, ["R1.3", "R1.1", "R1.2"]);
    assert.deepEqual(found.repos, ["o/a", "o/b"]);
    assert.deepEqual(found.missing,
      [{ rules: ["R1.3", "R1.1", "R1.2"], repos: ["o/a", "o/b"] }]);
    assert.deepEqual(found.problems, []);
    assert.equal(found.complete, false);
    assert.deepEqual(refusals(found),
      ["R1.3, R1.1, R1.2 have no answer for o/a, o/b"]);
  });

  it("accepts entries that answer every pair once, matching names without case", () => {
    const given = [
      entry(["R1.3", "R1.1"], ["O/A", "o/b"]),
      entry(["R1.2"], ["o/a"]),
      entry(["R1.2"], ["o/B"]),
    ];
    const found = judgeImpact(given, difference, repos);
    assert.equal(found.complete, true);
    assert.deepEqual(found.given[0], entry(["R1.3", "R1.1"], ["o/a", "o/b"]));
    assert.deepEqual(impactOf(found, repos), { repos, entries: found.given });
    assert.deepEqual(impactOf(judgeImpact([entry(["R1.3", "R1.1", "R1.2"], ["o/a"]),
      entry(["R1.3", "R1.1", "R1.2"], ["o/b"])], difference, repos), repos).repos,
    repos);
  });

  it("groups the rules that lack the same repositories", () => {
    const found = judgeImpact(
      [entry(["R1.1"], ["o/a"]), entry(["R1.3"], ["o/b"])], difference, repos);
    assert.deepEqual(found.missing, [
      { rules: ["R1.3"], repos: ["o/a"] },
      { rules: ["R1.1"], repos: ["o/b"] },
      { rules: ["R1.2"], repos: ["o/a", "o/b"] },
    ]);
    assert.deepEqual(refusals(found), [
      "R1.3 has no answer for o/a",
      "R1.1 has no answer for o/b",
      "R1.2 has no answer for o/a, o/b",
    ]);
  });

  it("reports each problem next to the missing pairs", () => {
    const given = [
      "text",
      null,
      { rules: "R1.1", repos: ["o/a"], change: true, reason: "x" },
      { rules: ["R1.1"], repos: ["o/a"], change: "yes", reason: 1 },
      entry([], []),
      entry(["R9.9", "R9.9", "R1.1"], ["x/y", "x/y", "o/a"], "  "),
      entry(["R1.1"], ["o/a"]),
      [],
      { rules: [1], repos: "o/a", change: true, reason: "x" },
    ];
    const found = judgeImpact(given, difference, repos);
    assert.deepEqual(found.problems, [
      "impact entry 1 is not an object",
      "impact entry 2 is not an object",
      "impact entry 3 has a missing or mistyped field: rules",
      "impact entry 4 has a missing or mistyped field: change, reason",
      "impact entry 5 names no rule",
      "impact entry 5 names no repository",
      "impact entry 6 names R9.9, which the batch does not add, change or delete",
      "impact entry 6 names x/y, not a repository of the project",
      "impact entry 6 has an empty reason",
      "R1.1 for o/a is answered more than once",
      "impact entry 8 is not an object",
      "impact entry 9 has a missing or mistyped field: rules, repos",
    ]);
    assert.equal(found.complete, false);
    assert.equal(found.given.length, 9);
    assert.equal(refusals(found).length, found.problems.length + 2);
  });

  it("names a repeated pair once, also within one entry", () => {
    const found = judgeImpact([
      entry(["R1.1", "R1.1", "R1.1"], ["o/a", "o/a"]),
      entry(["R1.1"], ["o/a"]),
    ], difference, repos);
    assert.deepEqual(found.problems, ["R1.1 for o/a is answered more than once"]);
  });

  it("refuses an impact that is not a list", () => {
    const found = judgeImpact({}, difference, repos);
    assert.deepEqual(found.problems, ["the impact is a list of entries"]);
    assert.equal(found.given.length, 0);
  });
});

describe("paging a stored impact", () => {
  it("answers entries within a page and the cursor of the next one", () => {
    const entries = Array.from({ length: 12 }, (_, i) =>
      entry([`R1.${i}`], ["o/a"], "z".repeat(10_000)));
    const impact = { repos, entries };
    const first = impactPage(impact, 3, 0);
    assert.deepEqual(first.repos, repos);
    assert.ok(first.entries.length < 12);
    assert.match(first.next!, /^3\.\d+\.0$/);
    const last = impactPage(impact, 3, Number(first.next!.split(".")[1]));
    assert.ok(last.entries.length > 0);
    assert.equal(impactPage({ repos, entries: entries.slice(0, 1) }, 3, 0).next,
      undefined);
  });
});
