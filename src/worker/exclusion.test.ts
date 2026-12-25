// The exclusion flow, with the records and cases of gh-nibfin's reader and resume
// operation (`testdata/exclusion` holds its fixtures; the account that writes
// Nibfin's comments is the App's bot here).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import "./fake-cloudflare.test.ts";
import { upsertMarkedComment } from "../github/index.ts";
import { readLiveDecision } from "../stages/choice.ts";
import {
  decide,
  issueRef,
  optionsRecordBody,
  permissions,
} from "../stages/fake-choice.test.ts";
import { fakeIssue, fakeIssues } from "../stages/fake-job.test.ts";
import {
  parseDecision,
  pendingDigest,
} from "../stages/repair-record.ts";
import { formatDecision } from "../stages/repair-format.ts";
import { parseRecordText, validOptions } from "./exclusion-text.ts";
import {
  answerExclusion,
  causeDigest,
  type Decision,
  exclusionAnswer,
  exclusionRead,
  maxCommentPages,
  maxEventPages,
  previewExclusion,
  readExclusion,
} from "./exclusion.ts";
import { bot, FakeGitHub, meId } from "./fake-exclusion.test.ts";
import { appConfig, request } from "./fake-worker.test.ts";

const { default: entry } = await import("./index.ts");

let logMock: ReturnType<typeof mock.method>;
beforeEach(() => {
  logMock = mock.method(console, "log", () => undefined);
});
afterEach(() => logMock.mock.restore());

const fixture = (name: string) =>
  readFileSync(new URL(`testdata/exclusion/${name}`, import.meta.url), "utf8");

const pendingMarker = "<!-- nibfin:pending -->";
const recordMarker = "<!-- nibfin:repair -->";
const pendingBody = `${pendingMarker}\nNibfin stopped and needs a person.\n`;
const noRecord = "No repair record covers this stop yet; see the pending comment";
const noCause =
  "No current Nibfin comment explains this stop. To let Nibfin go on, use resume.";

function recordBody(forBody: string, status = "waiting-for-choice", action = "options") {
  return `${recordMarker}\n<!-- nibfin:repair-state for=${pendingDigest(forBody)} ` +
    `status=${status} action=${action} handled= -->\n` +
    "Nibfin's repair stage looked at the latest `pending` stop.\n\n" +
    "- Category: E, product decision\n- Reason: Two merges conflict.\n" +
    "- Evidence: code `X`\n- Done: Nothing; `pending` stays.\n" +
    "- Advice: Choose one option below.\n\n### Options\n\n" +
    "1. **Keep it**\n   It stays.\n   Issue change: None.\n" +
    "2. **Drop it** (recommended)\n   It goes.\n   Issue change: The sentence goes.\n" +
    "3. **Split it**\n   Two Issues.\n   Issue change: A new Issue.";
}

/** A pending Issue waiting for a choice, with Core's pending comment and record. */
function setup(...labels: string[]) {
  const github = new FakeGitHub();
  if (labels.length > 0) {
    github.labels = labels;
  }
  github.event("labeled", "pending", "2026-11-28T00:00:00Z");
  const pending = github.core(pendingBody);
  const record = github.core(recordBody(pendingBody));
  return { github, pending, record, ref: `${record}:${pendingDigest(pendingBody)}` };
}

const target = { repo: "o/r", issue: 7 };
const read = (github: FakeGitHub) =>
  readExclusion(github, appConfig, "ghu_me", target);
const preview = (github: FakeGitHub, decision: Decision) =>
  previewExclusion(github, appConfig, "ghu_me", target, decision);
const answer = (github: FakeGitHub, ref: string, decision: Decision) =>
  answerExclusion(github, appConfig, "ghu_me", target, { ref, decision });

describe("record text", () => {
  it("reads the options of a record", () => {
    const text = parseRecordText(fixture("choose.md"));
    assert.deepEqual(
      [text.category, text.reason, text.done, text.advice],
      ["E, product decision", "The Issue needs a choice between two merges.",
        "Nothing; `pending` stays.", "Choose one option below."]);
    assert.equal(text.evidence,
      "code `STAGE_BLOCKED`\n  - the Shape says `a`\n  - the Issue says `b`");
    assert.deepEqual(text.options, [
      {
        number: 1,
        title: "Keep the `pause` confirmation",
        consequence: "The Owner confirms the merge.\n\nReview waits for the Owner.",
        issue_change:
          "The merge sentence gains the `pause` part.\nThe Inputs list #780.",
        recommended: false,
      },
      {
        number: 2,
        title: "Drop it **now**",
        consequence: "The PR merges on a clean review.",
        issue_change: "The merge sentence loses the `pause` part.",
        recommended: true,
      },
      {
        number: 3,
        title: "Split the Issue",
        consequence: "Two smaller PRs.",
        issue_change: "Scope opens a new Issue.",
        recommended: false,
      },
    ]);
    assert.ok(validOptions(text.options));
  });

  it("reads the follow-up steps and the bug report, with CRLF too", () => {
    const text = parseRecordText(fixture("steps.md"));
    assert.deepEqual(text.steps, [
      { text: "Read the failed run.", link: "https://github.com/o/r/actions/runs/1" },
      {
        text: "Upgrade the workflows: then rerun.",
        command: "gh nibfin upgrade -R o/r\n\necho ```done```",
      },
      { text: "Remove the `pending` label." },
    ]);
    assert.deepEqual(text.bug_report, {
      url: "https://github.com/taco3064/nibfin-core/issues/new",
      title: "Route fails on the same step",
      body: "## What happened\n\n```text\nboom\n```\n\n### Not a heading",
    });
    assert.equal(text.category, "B, Nibfin process error");
    assert.deepEqual(text.options, []);
    const crlf = fixture("steps.md").replaceAll("\n", "\r\n");
    assert.deepEqual(parseRecordText(crlf), text);
  });

  it("leaves out what does not parse", () => {
    const text = parseRecordText(
      "### Options\n\nintro\n1. **A**\nout\n\n### Steps\n\n1. a\n   ```\n   open\n\n" +
      "### Bug report for Nibfin\n\n```\nunclosed");
    assert.deepEqual(text.options, [{
      number: 1, title: "A", consequence: "", issue_change: "", recommended: false,
    }]);
    assert.deepEqual(text.steps, [{ text: "a" }]);
    assert.equal(text.bug_report, null);
    assert.equal(text.reason, "");
  });

  it("joins the lines that continue a field", () => {
    const text = parseRecordText("- Reason: one\n  two\n- Done: x\n  - nested");
    assert.deepEqual([text.reason, text.done], ["one two", "x"]);
  });

  it("holds options to 2–4, numbered, titled and one recommended", () => {
    const o = (number: number, recommended = false, title = "t") =>
      ({ number, title, recommended, consequence: "", issue_change: "" });
    for (const [options, valid] of [
      [[o(1, true), o(2)], true],
      [[o(1), o(2), o(3, true), o(4)], true],
      [[o(1, true)], false],
      [[o(1, true), o(2), o(3), o(4), o(5)], false],
      [[o(1), o(2)], false],
      [[o(1, true), o(2, true)], false],
      [[o(1, true), o(3)], false],
      [[o(1, true), o(2, false, " ")], false],
    ] as const) {
      assert.equal(validOptions(options), valid);
    }
  });

  it("reads the live record and Core's digest", async () => {
    const pending = fixture("pending-778.md");
    assert.equal(await causeDigest(pending), "c8770c02565cb645");
    assert.equal(await causeDigest(pending), pendingDigest(pending));
    const text = parseRecordText(fixture("record-778.md"));
    assert.equal(text.reason,
      "The repair stage cannot decide the code `STAGE_BLOCKED` by itself yet.");
    assert.deepEqual([text.options, text.steps, text.bug_report], [[], [], null]);
  });

  it("writes and reads decisions as Core does", () => {
    assert.equal(formatDecision(2), "<!-- nibfin:decision option=2 -->");
    for (const [body, option] of [
      ["<!-- nibfin:decision option=3 -->\nChose option 3.", 3],
      ["  <!-- nibfin:decision option=1 -->  \r\nmore", 1],
      [" 3 \n", 3],
      ["3\nbecause", undefined],
      ["0", undefined],
      ["03", undefined],
      ["9007199254740992", undefined],
      ["9007199254740991", 9007199254740991],
    ] as const) {
      assert.equal(parseDecision(body), option, body);
    }
  });
});

describe("reading an exclusion", () => {
  it("answers the options of a record that waits for a choice", async () => {
    const { github, record, ref } = setup("pending", "pause");
    const found = await read(github);
    assert.equal(found.state, "waiting-for-choice");
    assert.equal(found.reason, "Two merges conflict.");
    assert.equal(found.options.length, 3);
    assert.deepEqual([found.steps, found.bug_report, found.newest], [[], null, null]);
    assert.deepEqual(found.record, {
      id: record, url: found.record!.url, for: pendingDigest(pendingBody), ref,
    });
    assert.equal(found.cause!.key, "pending");
    assert.deepEqual(found.you, { login: "me", can_answer: true });
    assert.deepEqual([found.pending, found.paused, found.title], [true, true, "Seven"]);
    assert.equal(found.closed, false);
    const asApp = github.calls.filter((c) => !c.auth.endsWith(" ghu_me"));
    assert.deepEqual(asApp.map((c) => c.path), ["/app"]);
    github.state = "closed";
    assert.equal((await read(github)).closed, true);
  });

  it("answers the state of Core's other records", async () => {
    for (const [name, state, steps] of [
      ["wait.md", "repairing", 0],
      ["steps.md", "needs-person", 3],
    ] as const) {
      const github = new FakeGitHub();
      github.core(fixture("pending.md"));
      github.core(fixture(name));
      const found = await read(github);
      assert.deepEqual([found.state, found.steps.length], [state, steps], name);
      assert.deepEqual(found.options, []);
      assert.ok(found.record);
    }
  });

  it("takes only the oldest comments of Nibfin's bot", async () => {
    const github = new FakeGitHub();
    github.add(6, "mallory", fixture("choose.md"));
    github.core(fixture("pending.md"));
    github.core(fixture("choose.md"));
    github.core(`${pendingMarker}\nlater copy`);
    github.add(7, "alice", formatDecision(2));
    const found = await read(github);
    assert.equal(found.state, "waiting-for-choice");
    assert.deepEqual(
      [found.newest!.author, found.newest!.option], ["alice", 2]);
  });

  it("judges a record that does not cover the stop", async () => {
    const cases: Array<[string, (github: FakeGitHub) => void]> = [
      ["another digest", (g) => {
        g.comments[1].body = recordBody("another stop");
      }],
      ["a stale cause", (g) => g.event("unlabeled", "pending", "2026-11-29T00:00:00Z")],
      ["no record", (g) => g.comments.pop()],
      ["an unreadable record", (g) => {
        g.comments[1].body = recordMarker;
      }],
      ["no comment", (g) => {
        g.comments = [];
      }],
    ];
    for (const [name, change] of cases) {
      const { github } = setup();
      change(github);
      const found = await read(github);
      assert.deepEqual(
        [found.state, found.reason, found.record, found.category, found.newest],
        ["needs-person",
          name === "a stale cause" || name === "no comment" ? noCause : noRecord,
          null, "", null], name);
    }
  });

  it("covers a Scope stop by Core's reader rule", async () => {
    const github = new FakeGitHub();
    const scope = "<!-- nibfin:scope-request -->\nA stop.";
    github.event("unlabeled", "bug", "2026-11-29T00:00:00Z");
    github.event("unlabeled", "pending", "2026-11-27T00:00:00Z");
    github.event("unlabeled", "pending", "2026-11-26T00:00:00Z");
    github.core(`${pendingMarker}\nold`, "2026-11-26T00:00:00Z");
    github.core(scope);
    github.core(recordBody(scope));
    const found = await read(github);
    assert.equal(found.state, "waiting-for-choice");
    assert.equal(found.cause!.key, "scope-request");
  });

  it("needs a person when the options are not valid, keeping the text", async () => {
    const { github } = setup();
    github.comments[1].body = recordBody(pendingBody).replace(" (recommended)", "");
    const found = await read(github);
    assert.deepEqual([found.state, found.options], ["needs-person", []]);
    assert.equal(found.category, "E, product decision");
    assert.ok(found.record);
  });

  it("names a record without a reason", async () => {
    const { github } = setup();
    github.comments[1].body =
      recordBody(pendingBody).replace("- Reason: Two merges conflict.\n", "");
    assert.equal((await read(github)).reason, "See the repair record");
  });

  it("has no state without pending", async () => {
    const { github } = setup("pause");
    github.push = false;
    const found = await read(github);
    assert.deepEqual(
      [found.pending, found.state, found.record, found.cause], [false, null, null, null]);
    assert.equal(found.you.can_answer, false);
  });

  it("takes the newest comment Core can read as a decision", async () => {
    const { github } = setup();
    // Created before the record's last update: not a candidate.
    github.comments[1].updated_at = "2026-11-28T00:30:00Z";
    const at = (hour: number) => `2026-11-28T0${hour}:00:00Z`;
    github.add(1, "a", "1", "2026-11-28T00:10:00Z");
    assert.equal((await read(github)).newest, null);
    github.add(1, "a", formatDecision(1), at(1));
    github.add(2, "b", " 3\r\n", at(2));
    const own = github.add(3, "c", "I think 2,\r\nbut maybe not", at(3));
    github.add(4, bot, "<!-- nibfin:choice -->\nstate", at(4));
    github.core(fixture("choice-applied.md"), at(4));
    github.add(5, "d", " \n\t", at(4));
    github.add(0, "", "ghost", at(4));
    github.add(6, "e", "  <!-- nibfin:pending -->  \nx", at(4));
    assert.deepEqual((await read(github)).newest, {
      id: own,
      url: `https://github.com/o/r/issues/7#issuecomment-${own}`,
      author: "c",
      option: null,
    });
    // The same time: the higher id is newer.
    github.add(1, "a", formatDecision(2), at(3));
    assert.equal((await read(github)).newest!.option, 2);
  });

  it("reads every page, and refuses a history beyond the caps", async () => {
    const { github } = setup();
    const events = github.events;
    github.events = [
      ...Array.from({ length: 100 }, () => ({ event: "assigned" })), ...events,
    ];
    github.comments.unshift(...Array.from({ length: 100 }, () => ({ id: 1 })));
    assert.equal((await read(github)).state, "waiting-for-choice");
    for (const [key, pages] of [
      ["events", maxEventPages], ["comments", maxCommentPages],
    ] as const) {
      const long = setup().github;
      long[key] = Array.from({ length: pages * 100 }, () => ({}));
      await assert.rejects(
        answer(long, "1:x", { option: 1 }), { code: "ISSUE_HISTORY_TOO_LONG" });
      assert.deepEqual(long.writes(), []);
    }
  });

  it("fails as GitHub does", async () => {
    const issue = "/repos/o/r/issues/7";
    for (const [path, status, body, code] of [
      [issue, 404, {}, "ISSUE_NOT_FOUND"],
      [issue, 401, {}, "USER_TOKEN_INVALID"],
      [issue, 200, {}, "GITHUB_UNAVAILABLE"],
      ["/app", 200, {}, "GITHUB_UNAVAILABLE"],
      [`${issue}/events`, 500, {}, "GITHUB_UNAVAILABLE"],
      [`${issue}/comments`, 200, {}, "GITHUB_UNAVAILABLE"],
    ] as const) {
      const { github } = setup();
      github.override = (sent) =>
        sent.path === path ? Response.json(body, { status }) : undefined;
      await assert.rejects(read(github), { code }, `${path} ${status}`);
    }
  });
});

const optionBody = "<!-- nibfin:decision option=2 -->\nChose option 2.";

describe("previewing an answer", () => {
  it("lists what would change and writes nothing", async () => {
    const { github, ref } = setup("pending", "pause");
    const found = await preview(github, { option: 2 });
    assert.equal(found.ref, ref);
    assert.deepEqual(found.changes, [
      {
        item: "decision",
        current: "no decision",
        after: "option 2 by me",
        comment: optionBody,
        option_title: "Drop it",
        no_change: false,
      },
      { item: "pause", current: "present", after: "removed", no_change: false },
      { item: "pending", current: "present", after: "removed", no_change: false },
    ]);
    assert.deepEqual(github.writes(), []);
  });

  it("shows a reply as written, and a listed number as its option", async () => {
    const { github } = setup();
    github.add(5, "bob", "1");
    const [reply] = (await preview(github, { reply: "\n Keep it,\r\nthen. \n" })).changes;
    assert.deepEqual(reply, {
      item: "decision",
      current: "option 1 by bob",
      after: "a reply by me",
      comment: "Keep it,\r\nthen.",
      no_change: false,
    });
    const [number] = (await preview(github, { reply: " 3 " })).changes;
    assert.equal("after" in number && number.after, "option 3 by me");
    const [unlisted] = (await preview(github, { reply: "9" })).changes;
    assert.equal("after" in unlisted && unlisted.after, "a reply by me");
  });

  it("says when it already is the user's newest decision", async () => {
    const { github } = setup();
    github.add(5, "bob", "Split it.");
    const [other] = (await preview(github, { reply: "Split it." })).changes;
    assert.equal(other.no_change, false);
    assert.equal(other.current, "a reply by bob");
    github.add(meId, "me", optionBody);
    const [own] = (await preview(github, { option: 2 })).changes;
    assert.equal(own.no_change, true);
  });
});

describe("answering", () => {
  it("writes the option, removes pause then pending and reads back", async () => {
    const { github, ref } = setup("pending", "pause");
    const done = await answer(github, ref, { option: 2 });
    assert.deepEqual(github.posts(), [{ body: optionBody }]);
    assert.deepEqual(github.writes(),
      ["POST /comments", "DELETE /labels/pause", "DELETE /labels/pending"]);
    assert.equal(done.written, true);
    assert.deepEqual(done.labels_removed, ["pause", "pending"]);
    assert.deepEqual(done.read_back, {
      decision: {
        confirmed: true,
        newest: { ...done.comment, author: "me", option: 2 },
      },
      labels: { confirmed: true, remaining: [] },
    });
  });

  it("writes a reply as its trimmed text, with no marker", async () => {
    const { github, ref } = setup();
    const done = await answer(github, ref, { reply: "\n  Keep it,\r\nbut later.\n\n" });
    assert.deepEqual(github.posts(), [{ body: "Keep it,\r\nbut later." }]);
    assert.ok(done.read_back.decision.confirmed);
    assert.equal(done.read_back.decision.newest!.option, null);
  });

  it("does not write the user's own newest decision again", async () => {
    for (const [body, decision] of [
      [optionBody, { option: 2 }],
      ["Keep it.\nThen ship.", { reply: "Keep it.\r\nThen ship.\n" }],
    ] as const) {
      const { github, ref } = setup();
      const own = github.add(meId, "me", body);
      github.core("<!-- nibfin:choice -->\nstate");
      const done = await answer(github, ref, decision);
      assert.deepEqual(github.posts(), []);
      assert.deepEqual([done.written, done.comment.id], [false, own]);
      assert.ok(done.read_back.decision.confirmed);
      assert.deepEqual(github.labels, []);
    }
  });

  it("writes again after another's decision", async () => {
    for (const other of ["3", optionBody, "I disagree."]) {
      const { github, ref } = setup();
      github.add(meId, "me", optionBody);
      github.add(5, "bob", other);
      const done = await answer(github, ref, { option: 2 });
      assert.deepEqual(github.posts(), [{ body: optionBody }]);
      assert.ok(done.read_back.decision.confirmed);
    }
  });

  it("does not confirm a decision another one followed", async () => {
    const { github, ref } = setup();
    github.override = (sent) => {
      if (sent.method === "DELETE") {
        github.add(5, "bob", "Actually, split it.");
        github.override = () => undefined;
      }
      return undefined;
    };
    const done = await answer(github, ref, { option: 2 });
    assert.equal(done.read_back.decision.confirmed, false);
    assert.equal(done.read_back.decision.newest!.author, "bob");
    assert.ok(done.read_back.labels.confirmed);
  });

  it("does not confirm a decision that is gone at the read-back", async () => {
    const { github, ref } = setup();
    github.override = (sent) => {
      if (sent.method === "DELETE") {
        github.comments.pop();
      }
      return undefined;
    };
    const done = await answer(github, ref, { option: 2 });
    assert.deepEqual(done.read_back.decision, { confirmed: false, newest: null });
  });

  it("reports labels that are still or again there", async () => {
    const { github, ref } = setup("pending", "pause");
    github.override = (sent) => {
      if (sent.method === "DELETE") {
        return Response.json([]);
      }
      return undefined;
    };
    const done = await answer(github, ref, { option: 2 });
    assert.deepEqual(done.read_back.labels,
      { confirmed: false, remaining: ["pause", "pending"] });
  });

  it("takes a label that is already gone, and a rerun after a failure", async () => {
    const { github, ref } = setup("pending", "pause");
    github.override = (sent) => sent.path.endsWith("/labels/pending")
      ? Response.json({}, { status: 500 })
      : undefined;
    await assert.rejects(
      answer(github, ref, { option: 2 }), { code: "GITHUB_UNAVAILABLE" });
    assert.deepEqual(github.labels, ["pending"]);
    github.override = (sent) => sent.path.endsWith("/labels/pending")
      ? (github.labels = [], Response.json({}, { status: 404 }))
      : undefined;
    const done = await answer(github, ref, { option: 2 });
    assert.equal(github.posts().length, 1);
    assert.deepEqual(done.labels_removed, ["pending"]);
    assert.ok(done.read_back.labels.confirmed);
  });

  it("does not send the comment again when a failed attempt wrote it", async () => {
    const { github, ref } = setup();
    github.override = (sent) => {
      if (sent.method !== "POST") {
        return undefined;
      }
      github.add(meId, "me", optionBody);
      return new Response("{}", { status: 502 });
    };
    const done = await answer(github, ref, { option: 2 });
    assert.equal(github.posts().length, 1);
    assert.deepEqual(github.waits, [1]);
    assert.ok(done.written && done.read_back.decision.confirmed);
  });

  it("retries a comment that was not written, then gives up", async () => {
    for (const [status, code] of [
      [502, "GITHUB_UNAVAILABLE"], [401, "USER_TOKEN_INVALID"],
    ] as const) {
      const { github, ref } = setup();
      github.override = (sent) =>
        sent.method === "POST" ? new Response("{}", { status }) : undefined;
      await assert.rejects(answer(github, ref, { option: 2 }), { code });
      assert.equal(github.posts().length, 4);
      assert.deepEqual(github.labels, ["pending"]);
    }
    const { github, ref } = setup();
    github.override = (sent) =>
      sent.method === "POST" ? Response.json({}) : undefined;
    await assert.rejects(
      answer(github, ref, { option: 2 }), { code: "GITHUB_UNAVAILABLE" });
    // A failed look for the earlier attempt ends the write.
    github.override = (sent) => {
      if (sent.method !== "POST") {
        return undefined;
      }
      github.override = () => new Response("{}", { status: 500 });
      return new Response("{}", { status: 500 });
    };
    await assert.rejects(
      answer(github, ref, { option: 2 }), { code: "GITHUB_UNAVAILABLE" });
  });

  it("refuses what must not be written", async () => {
    type Case = [string, Decision, (github: FakeGitHub) => void, object];
    const none = () => undefined;
    const cases: Case[] = [
      ["no pending", { option: 1 }, (g) => (g.labels = ["pause"]),
        { code: "NOT_PENDING" }],
      ["a reader", { option: 1 }, (g) => (g.push = false),
        { code: "WRITE_PERMISSION_REQUIRED" }],
      ["advice", { option: 1 }, (g) => {
        g.comments[1].body = recordBody(pendingBody, "needs-person", "advice");
      }, {
        code: "NOT_WAITING_FOR_CHOICE",
        message: /waiting for a person to act.*Two merges/,
      }],
      ["a new stop", { option: 1 }, (g) => {
        g.comments[0].body = `${pendingBody}again`;
      }, { code: "NOT_WAITING_FOR_CHOICE" }],
      ["a replaced record", { option: 1 }, (g) => {
        g.comments[0].body = `${pendingBody}again`;
        g.comments[1].body = recordBody(`${pendingBody}again`);
      }, { code: "RECORD_CHANGED" }],
      ["an unknown option", { option: 4 }, none,
        { code: "OPTION_UNKNOWN", message: /1, 2, 3 \(recommended: 2\)/ }],
      ["a blank reply", { reply: " \n\t﻿ " }, none, { code: "REPLY_INVALID" }],
      ["a machine reply", { reply: "<!-- bot:x -->\nhi" }, none,
        { code: "REPLY_INVALID" }],
    ];
    for (const [name, decision, change, error] of cases) {
      const { github, ref } = setup();
      change(github);
      await assert.rejects(answer(github, ref, decision), error, name);
      assert.deepEqual(github.writes(), [], name);
    }
  });

  it("writes decisions that Core reads as meant", async () => {
    const cause = `${pendingMarker}\nStop.`;
    const forCause = pendingDigest(cause);
    const record = optionsRecordBody(forCause);
    for (const [decision, option] of [
      [{ option: 2 }, 2], [{ reply: "Neither; wait." }, undefined],
    ] as const) {
      const github = new FakeGitHub();
      github.core(cause);
      github.core(`${recordMarker}\n${record}`);
      const found = await read(github);
      assert.equal(found.state, "waiting-for-choice");
      await answer(github, found.record!.ref, decision);
      const [{ body }] = github.posts() as Array<{ body: string }>;

      const issues = fakeIssues(fakeIssue({ labels: ["scope"] }));
      permissions(issues);
      await upsertMarkedComment(issues.github.client, issueRef, "repair", record);
      decide(issues, body);
      const choice = await readLiveDecision(issues.github.client, issueRef);
      assert.equal(choice!.option, option);
      assert.equal(choice!.text, body);
    }
  });
});

describe("/exclusion", () => {
  const get = (github: FakeGitHub, query: string) =>
    exclusionRead(
      github, appConfig, request(`/exclusion${query}`, { token: "ghu_me" }));
  const post = (github: FakeGitHub, body: unknown) =>
    exclusionAnswer(github, appConfig, new Request("https://worker.example/exclusion", {
      method: "POST",
      headers: { authorization: "Bearer ghu_me" },
      body: JSON.stringify(body),
    }));

  it("reads and answers with the user's token", async () => {
    const { github, ref } = setup();
    const found = await (await get(github, "?repo=o/r&issue=7")).json() as
      { record: { ref: string } };
    assert.equal(found.record.ref, ref);
    const done = await post(github, { repo: "o/r", issue: 7, ref, reply: "Later." });
    assert.equal(done.status, 200);
    assert.deepEqual(github.posts(), [{ body: "Later." }]);
  });

  it("refuses another query or body before asking GitHub", async () => {
    const github = new FakeGitHub();
    for (const query of [
      "", "?repo=o/r", "?repo=o&issue=7", "?repo=o/r/x&issue=7", "?repo=o/..&issue=7",
      "?repo=o/r&issue=0", "?repo=o/r&issue=7x", "?repo=o/r&issue=7&x=1",
      "?repo=o/r&issue=7&issue=8", "?repo=o/r&issue=99999999999999999999",
    ]) {
      await assert.rejects(get(github, query), { code: "QUERY_INVALID" }, query);
    }
    const good = { repo: "o/r", issue: 7, ref: "1:x", option: 1 };
    for (const change of [
      { repo: "o" }, { issue: "7" }, { issue: 0 }, { ref: undefined },
      { option: undefined }, { option: "1" }, { option: 1.5 }, { reply: "x" },
      { option: undefined, reply: 1 },
    ]) {
      await assert.rejects(post(github, { ...good, ...change }),
        { code: "BODY_INVALID" }, JSON.stringify(change));
    }
    assert.deepEqual(github.calls, []);
  });

  it("is answered at the root by the entry, for a user token only", async () => {
    const env = {
      NIBFIN_APP_CLIENT_ID: "Iv1.client",
      NIBFIN_APP_PRIVATE_KEY: appConfig.privateKey,
      NIBFIN_WEBHOOK_SECRET: "SECRET",
      QUEUE: {
        idFromName: () => assert.fail("no object is asked"),
        get: () => assert.fail("no object is asked"),
      },
    };
    for (const method of ["GET", "POST"]) {
      const answered = await entry.fetch(request("/exclusion", { method }), env);
      assert.equal(answered.status, 401);
    }
    const other = await entry.fetch(request("/exclusion", { method: "PUT" }), env);
    assert.equal(other.status, 404);
  });
});
