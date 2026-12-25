// The Issue counts of the views and the station count of the person view.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { issueCounts, issueLines, ownStations, runCounts } from "./views-text.ts";
import type { Listed, Repair, Status } from "./views.ts";

const emptyStatus: Status = {
  hosts: [],
  shared: { total: 0, busy: 0 },
  verification: { total: 0, busy: 0 },
  queued: 0,
  running: 0,
  jobs: [],
  records: [],
  diagnostics: [],
};

const station = (name: string, login: string, total: number, busy: number) => ({
  name,
  login,
  online: true,
  slots: { claude: total },
  verification: 0,
  shared: { total, busy },
  busy,
});

describe("own stations", () => {
  it("counts a station serving two installations once", () => {
    const first = { ...emptyStatus, hosts: [station("box", "ann", 3, 1)] };
    const second = {
      ...emptyStatus,
      hosts: [
        station("box", "ann", 3, 2),
        { ...station("off", "ann", 4, 0), online: false },
      ],
    };
    assert.deepEqual(
      ownStations([first, second], "Ann"), { count: 1, total: 5, busy: 3 });
  });

  // One station, told to one installation after another as [busy, total].
  const served = (...told: [number, number][]) => ownStations(told.map(
    ([busy, total]) =>
      ({ ...emptyStatus, hosts: [station("box", "ann", total, busy)] })), "ann");

  it("adds up the busy places and counts the shared free places once", () => {
    assert.deepEqual(served([2, 5], [1, 4]), { count: 1, total: 6, busy: 3 });
  });

  it("counts all places busy across two installations", () => {
    assert.deepEqual(served([3, 3], [3, 3]), { count: 1, total: 6, busy: 6 });
  });

  it("takes the largest number of free places, in either order", () => {
    assert.deepEqual(served([2, 5], [1, 3]), { count: 1, total: 6, busy: 3 });
    assert.deepEqual(served([1, 3], [2, 5]), { count: 1, total: 6, busy: 3 });
  });

  it("keeps the numbers of a station serving one installation", () => {
    assert.deepEqual(served([1, 3]), { count: 1, total: 3, busy: 1 });
  });

  it("never counts more busy places than places", () => {
    assert.deepEqual(served([3, 1]), { count: 1, total: 3, busy: 3 });
    assert.deepEqual(served([3, 1], [0, 2]), { count: 1, total: 5, busy: 3 });
  });

  it("adds up two stations serving two installations", () => {
    const first = {
      ...emptyStatus,
      hosts: [station("box", "ann", 5, 2), station("rig", "ann", 2, 2)],
    };
    const second = {
      ...emptyStatus,
      hosts: [station("box", "ann", 4, 1), station("rig", "ann", 1, 1)],
    };
    assert.deepEqual(
      ownStations([first, second], "ann"), { count: 2, total: 9, busy: 6 });
  });

  it("counts each of the user's online stations", () => {
    const status = {
      ...emptyStatus,
      hosts: [station("box", "ann", 3, 1), station("rig", "ann", 2, 2),
        station("other", "bob", 9, 9)],
    };
    assert.deepEqual(ownStations([status], "ann"), { count: 2, total: 5, busy: 3 });
  });
});

describe("waiting for the user and paused", () => {
  const listed = (
    pause: boolean,
    pending: boolean,
    state?: Repair["state"],
  ): Listed => ({
    repo: "ann/app",
    permission: "ADMIN",
    blockedByComplete: true,
    latestRun: "none",
    nextJob: null,
    issue: {
      number: 1,
      title: "t",
      url: "u",
      labels: [],
      stage: null,
      pause,
      pending,
      ...(state === undefined ? {} : { repair: { state, reason: "r" } }),
      createdAt: "2026-12-01T00:00:00Z",
      blockedBy: [],
      runs: null,
    },
  });
  const counted = (item: Listed) => {
    const { needs_you: needs, paused, repairing } = issueCounts([item]);
    return [needs, paused, repairing];
  };

  const cases: [string, Listed, number[]][] = [
    ["pause only", listed(true, false), [0, 1, 0]],
    ["pending only", listed(false, true, "choose"), [1, 0, 0]],
    ["pending with an unread state", listed(false, true), [1, 0, 0]],
    ["pending and pause", listed(true, true, "act"), [1, 0, 0]],
    ["pending and pause with an unread state", listed(true, true), [1, 0, 0]],
    ["pending being repaired", listed(false, true, "repairing"), [0, 0, 1]],
    ["pending and pause while repaired", listed(true, true, "repairing"), [0, 1, 1]],
    ["neither label", listed(false, false), [0, 0, 0]],
  ];
  for (const [name, item, expected] of cases) {
    it(`counts an Issue with ${name}`, () => {
      assert.deepEqual(counted(item), expected);
    });
  }

  it("names both numbers in the text", () => {
    const issues = [listed(true, false), listed(false, true), listed(true, false)];
    const lines = issueLines(
      issueCounts(issues), runCounts(issues, false), false, issues);
    assert.ok(lines.includes(
      "Needs you: 1; paused: 2; repairing: 0; blocked by an open Issue: 0."));
  });
});
