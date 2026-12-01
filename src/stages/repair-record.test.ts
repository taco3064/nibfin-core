import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import {
  currentCause,
  formatOptions,
  formatRepairRecord,
  isMachineComment,
  parseDecision,
  parseOptions,
  parseRepairRecord,
  pendingDigest,
  recordApplies,
  type RepairState,
  type RepairStatusInput,
  recordReason,
} from "./repair-record.ts";

const text = {
  category: "external temporary problem",
  reason: "It looks temporary.",
  evidence: "code `STAGE_GIT_FAILED`",
  done: "Removed `pending`.",
  advice: "None needed.",
};

const pendingBody = "<!-- nibfin:pending -->\nNibfin stopped and needs a person.";
const digest = pendingDigest(pendingBody);

describe("repair record", () => {
  it("digests the exact body with SHA-256", () => {
    const full = createHash("sha256").update(pendingBody).digest("hex");
    assert.equal(digest, full.slice(0, 16));
    assert.notEqual(pendingDigest(`${pendingBody} `), digest);
  });

  it("round-trips the state line and shows the R4.49 lines", () => {
    const states: RepairState[] = [
      {
        for: digest,
        status: "repairing",
        action: "retry",
        handled: ["STAGE_GIT_FAILED"],
      },
      {
        for: digest,
        status: "repairing",
        action: "wait",
        handled: ["STAGE_GIT_FAILED", "AGENT_USAGE_LIMIT"],
        reset: "2026-11-27T18:00:00Z",
      },
      { for: digest, status: "needs-person", action: "advice", handled: [] },
    ];
    for (const state of states) {
      const body = formatRepairRecord(state, text);
      assert.deepEqual(parseRepairRecord(body), state);
      assert.deepEqual(parseRepairRecord(`<!-- nibfin:repair -->\n${body}`), state);
      assert.ok(!body.split("\n")[0].slice(4, -3).includes("--"));
    }
    const body = formatRepairRecord(states[0], text);
    assert.equal(
      body.split("\n")[0],
      `<!-- nibfin:repair-state for=${digest} status=repairing action=retry ` +
        "handled=STAGE_GIT_FAILED -->",
    );
    for (const line of [
      "- Category: external temporary problem",
      "- Reason: It looks temporary.",
      "- Evidence: code `STAGE_GIT_FAILED`",
      "- Done: Removed `pending`.",
      "- Advice: None needed.",
    ]) {
      assert.ok(body.includes(`\n${line}`), line);
    }
  });

  it("round-trips the repair agent's actions and shows details last (#778)", () => {
    for (const [status, action] of [
      ["repairing", "agent"],
      ["repairing", "rerun"],
      ["repairing", "amend"],
      ["waiting-for-choice", "options"],
    ] as const) {
      const state: RepairState = { for: digest, status, action, handled: ["NONE"] };
      assert.deepEqual(parseRepairRecord(formatRepairRecord(state, text)), state);
    }
    const state: RepairState = {
      for: digest,
      status: "waiting-for-choice",
      action: "options",
      handled: [],
    };
    const body = formatRepairRecord(state, {
      ...text,
      details: "\n### Options\n\n1. A\n",
    });
    assert.ok(body.endsWith("- Advice: None needed.\n\n### Options\n\n1. A"));
  });

  it("refuses to write an invalid state", () => {
    const bad = { for: "x", status: "repairing", action: "retry", handled: [] } as const;
    assert.throws(() => formatRepairRecord(bad, text), TypeError);
  });

  it("reads a missing or unknown state line as no record", () => {
    const line = (rest: string) => `<!-- nibfin:repair-state for=${digest} ${rest} -->`;
    for (const body of [
      "",
      "<!-- nibfin:repair -->",
      "Some text",
      line("status=done action=retry handled="),
      line("status=repairing action=jump handled="),
      line("status=repairing action=wait handled=AGENT_USAGE_LIMIT"),
    ]) {
      assert.equal(parseRepairRecord(body), undefined, body);
    }
    assert.deepEqual(
      parseRepairRecord(line("status=waiting-for-choice action=advice handled=A,,B")),
      {
        for: digest,
        status: "waiting-for-choice",
        action: "advice",
        handled: ["A", "B"],
      },
    );
  });
});

describe("recordApplies", () => {
  const record = (status: RepairState["status"], forDigest = digest): RepairState => ({
    for: forDigest,
    status,
    action: "retry",
    handled: [],
  });
  const input = (overrides: Partial<RepairStatusInput>): RepairStatusInput => ({
    hasPendingLabel: true,
    pendingComment: { body: pendingBody, updatedAt: "2026-11-27T10:00:00Z" },
    lastUnlabeledPendingAt: null,
    record: record("repairing"),
    ...overrides,
  });

  it("is false without the pending label", () => {
    assert.equal(recordApplies(input({ hasPendingLabel: false })), false);
  });

  it("is true when the record covers the current comment", () => {
    assert.equal(recordApplies(input({})), true);
    const later = { lastUnlabeledPendingAt: "2026-11-27T09:59:59Z" };
    assert.equal(recordApplies(input(later)), true);
    const choice = input({ record: record("waiting-for-choice") });
    assert.equal(recordApplies(choice), true);
  });

  it("is false without a record or a current comment", () => {
    assert.equal(recordApplies(input({ record: null })), false);
    assert.equal(recordApplies(input({ record: undefined })), false);
    assert.equal(recordApplies(input({ pendingComment: null })), false);
  });

  it("is false when the record covers another body (a new stop)", () => {
    const other = input({ record: record("repairing", pendingDigest("older stop")) });
    assert.equal(recordApplies(other), false);
  });

  it("is false when pending came back without a new pending comment", () => {
    // After a successful retry Scope (or a workflow) adds `pending` again without
    // rewriting Nibfin's `pending` comment: the old `repairing` record still matches
    // its digest, but the comment predates the `unlabeled` event.
    for (const at of ["2026-11-27T10:00:00Z", "2026-11-27T10:00:01Z"]) {
      const stale = input({ lastUnlabeledPendingAt: at });
      assert.equal(recordApplies(stale), false, at);
    }
  });

  it("covers a Scope stop when given the comment currentCause picks", () => {
    const scope = {
      key: "scope-request",
      body: "<!-- nibfin:scope-request -->\nOnly a person can decide.",
      updatedAt: "2026-11-28T01:30:00Z",
    };
    const pending = {
      key: "pending",
      body: pendingBody,
      updatedAt: "2026-11-27T10:00:00Z",
    };
    const removed = "2026-11-28T00:00:00Z";
    const pendingComment = currentCause([pending, scope], removed);
    assert.equal(pendingComment, scope);
    const covered = input({
      pendingComment,
      lastUnlabeledPendingAt: removed,
      record: record("repairing", pendingDigest(scope.body)),
    });
    assert.equal(recordApplies(covered), true);
    // A record for the old `pending` comment does not apply to the Scope stop.
    const old = { ...covered, record: record("repairing") };
    assert.equal(recordApplies(old), false);
  });
});

describe("currentCause", () => {
  const removed = "2026-11-28T00:00:00Z";
  const at = (key: string, updatedAt: string) => ({ key, updatedAt });

  it("picks a comment changed after pending was last removed, either key", () => {
    // An updated (not newly created) comment counts by its `updated_at`.
    const scope = at("scope-request", "2026-11-28T00:51:27Z");
    const oldPending = at("pending", "2026-11-27T16:57:13Z");
    assert.equal(currentCause([oldPending, scope], removed), scope);
    const pending = at("pending", "2026-11-28T00:51:27Z");
    const oldScope = at("scope-request", "2026-11-27T16:57:13Z");
    assert.equal(currentCause([pending, oldScope], removed), pending);
  });

  it("is null when every comment predates the last removal", () => {
    const before = [at("pending", "2026-11-27T10:00:00Z"), at("scope-request", removed)];
    assert.equal(currentCause(before, removed), null);
    assert.equal(currentCause([null, undefined], removed), null);
    assert.equal(currentCause([], null), null);
  });

  it("picks the one changed last, and the pending comment on a tie", () => {
    const scope = at("scope-request", "2026-11-28T01:00:00Z");
    const newer = at("pending", "2026-11-28T01:00:01Z");
    const older = at("pending", "2026-11-28T00:59:59Z");
    const tie = at("pending", "2026-11-28T01:00:00Z");
    assert.equal(currentCause([scope, newer], removed), newer);
    assert.equal(currentCause([newer, scope], removed), newer);
    assert.equal(currentCause([older, scope], removed), scope);
    assert.equal(currentCause([scope, tie], removed), tie);
    assert.equal(currentCause([tie, scope], removed), tie);
    assert.equal(currentCause([older, scope], null), scope);
  });
});

describe("decision comment", () => {
  it("parses the marked decision", () => {
    assert.equal(parseDecision("<!-- nibfin:decision option=2 -->"), 2);
    assert.equal(parseDecision("<!-- nibfin:decision option=13 -->\nBecause."), 13);
  });

  it("takes a body that is only a number", () => {
    assert.equal(parseDecision("  3 \n"), 3);
  });

  it("ignores anything else", () => {
    for (const body of [
      "",
      "option 3",
      "0",
      "3 please",
      "<!-- nibfin:decision option=0 -->",
      "Text\n<!-- nibfin:decision option=2 -->",
      "99999999999999999999",
    ]) {
      assert.equal(parseDecision(body), undefined, body);
    }
  });
});

describe("isMachineComment", () => {
  it("is true for a comment that starts with any tool's marker", () => {
    for (const marker of [
      "<!-- nibfin:choice -->",
      " <!-- nibfin:shape-blocked --> ",
      "<!-- nibfin:stop at=2026-12-01T00:00:00Z -->",
      "<!-- nibfin-e2e:run 123 -->",
      "<!-- tool:x -->",
      "<!-- nibfin:Choice -->",
    ]) {
      assert.equal(isMachineComment(marker), true, marker);
      assert.equal(isMachineComment(`${marker}\nReport body`), true, marker);
    }
  });

  it("is false for the Dashboard's decision and a person's words", () => {
    for (const body of [
      "<!-- nibfin:decision option=2 -->",
      "<!-- nibfin:decision option=2 -->\nKeep the limit",
      "<!-- nibfin:decision -->",
      "Text\n<!-- nibfin:choice -->",
      "<!-- TODO: x -->",
      "<!-- TODO: x -->\nRaise the limit",
      "<!-- nibfin: -->",
      "2",
      "Raise the limit instead",
      "",
    ]) {
      assert.equal(isMachineComment(body), false, body);
    }
  });
});

describe("formatOptions and parseOptions", () => {
  const options = [
    {
      title: "Keep\nthe limit",
      consequence: "Large files stay unsupported.\n2. **not an option**",
      issueChange: "Out of scope gains large files.",
      recommended: false,
    },
    {
      title: "Raise the limit",
      consequence: "Large files work.",
      issueChange: "Outcome names the new limit.\n\nTests cover it.",
      recommended: true,
    },
  ];

  it("writes each option with its consequence and Issue change indented", () => {
    assert.equal(
      formatOptions(options),
      [
        "### Options",
        "",
        "1. **Keep the limit**",
        "   Large files stay unsupported.",
        "   2. **not an option**",
        "   Issue change: Out of scope gains large files.",
        "2. **Raise the limit** (recommended)",
        "   Large files work.",
        "   Issue change: Outcome names the new limit.",
        "",
        "   Tests cover it.",
      ].join("\n"),
    );
  });

  it("reads the options back, up to the next section", () => {
    const body = formatRepairRecord(
      {
        for: "0123456789abcdef",
        status: "waiting-for-choice",
        action: "options",
        handled: [],
      },
      { ...text, details: `${formatOptions(options)}\n\n### Later\n\n3. **No**` },
    );
    assert.deepEqual(parseOptions(body), [
      {
        number: 1,
        text: [
          "1. **Keep the limit**",
          "   Large files stay unsupported.",
          "   2. **not an option**",
          "   Issue change: Out of scope gains large files.",
        ].join("\n"),
      },
      {
        number: 2,
        text: [
          "2. **Raise the limit** (recommended)",
          "   Large files work.",
          "   Issue change: Outcome names the new limit.",
          "",
          "   Tests cover it.",
        ].join("\n"),
      },
    ]);
    assert.equal(recordReason(body), "It looks temporary.");
  });

  it("reads no options without the section", () => {
    assert.deepEqual(parseOptions("1. **One**"), []);
    assert.deepEqual(parseOptions("### Options\n\nno option"), []);
    assert.equal(recordReason("no reason"), undefined);
  });
});
