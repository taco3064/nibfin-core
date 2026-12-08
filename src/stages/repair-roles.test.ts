import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ResultCheckError, resultInstructions } from "./result.ts";
import {
  defaultRepairResult,
  parseIssueAmendment,
  parseRepairResult,
  repairClasses,
  repairRole,
} from "./repair-roles.ts";

const context = {
  body: "Body.\nOrigin: https://github.com/acme/app/issues/3",
  steps: 0,
};
const base = { summary: "The cause; next step.", evidence: ["a fact (job log)"] };
const options = [
  { title: "One", consequence: "c1", issueChange: "i1", recommended: true },
  { title: "Two", consequence: "c2", issueChange: "i2", recommended: false },
];
const step = {
  text: "Remove pending.",
  command: "gh issue edit 1 --remove-label pending",
};

function parse(value: unknown, given = context) {
  return parseRepairResult(value, given);
}

function rejects(value: unknown, pattern: RegExp, given = context) {
  assert.throws(
    () => parse(value, given),
    (error: unknown) =>
      error instanceof ResultCheckError && pattern.test(error.reason),
    pattern.source,
  );
}

describe("repairRole", () => {
  it("is the read-only repair role with the four outcomes", () => {
    assert.equal(repairRole.skill, "repair");
    assert.equal(repairRole.readOnly, true);
    const instructions = resultInstructions(repairRole.result);
    for (const outcome of ["RERUN", "AMEND", "DECIDE", "FOLLOW_UP"]) {
      assert.ok(instructions.includes(`- "${outcome}": \`class\``), outcome);
    }
    assert.match(instructions, /Visibility section/);
    assert.equal(Object.keys(repairClasses).join(""), "ABCDEF");
  });
});

describe("parseRepairResult", () => {
  it("reads each outcome", () => {
    assert.deepEqual(parse({ ...base, class: "C", outcome: "RERUN" }), {
      class: "C",
      summary: "The cause; next step.",
      evidence: ["a fact (job log)"],
      outcome: "RERUN",
    });
    const amend = parse({
      ...base,
      class: "D",
      outcome: "AMEND",
      body: "New.\nOrigin: https://github.com/acme/app/issues/3",
      changeSummary: "Fixed the path.",
    });
    assert.deepEqual(amend.outcome === "AMEND" && amend.blockedBy, []);
    const edge = parse({
      ...base,
      class: "D",
      outcome: "AMEND",
      blockedBy: ["https://github.com/acme/app/issues/9"],
      changeSummary: "Added the edge.",
    });
    assert.equal(edge.outcome === "AMEND" && edge.body, null);
    const decide = parse({ ...base, class: "E", outcome: "DECIDE", options });
    assert.deepEqual(decide.outcome === "DECIDE" && decide.options, options);
    const follow = parse({
      ...base,
      class: "B",
      outcome: "FOLLOW_UP",
      steps: [step, { text: "Read it.", link: "https://example.com/x" }],
      bugReport: { title: "T", body: "B" },
    });
    assert.deepEqual(follow.outcome === "FOLLOW_UP" && follow.bugReport, {
      title: "T",
      body: "B",
    });
    const plain = parse({
      ...base,
      class: "E",
      outcome: "FOLLOW_UP",
      steps: [step],
      bugReport: null,
    });
    assert.equal(plain.outcome === "FOLLOW_UP" && plain.bugReport, undefined);
  });

  it("reads the empty values the schema asks for as absent", () => {
    // Every key is present, as the strict schema makes the CLI write them.
    const empty = {
      ...base,
      body: "",
      blockedBy: [],
      changeSummary: "",
      options: [],
      steps: [],
      bugReport: null,
    };
    assert.equal(parse({ ...empty, class: "A", outcome: "RERUN" }).outcome, "RERUN");
    for (const body of ["", "  \n"]) {
      const edge = parse({
        ...empty,
        class: "D",
        outcome: "AMEND",
        body,
        blockedBy: ["https://github.com/acme/app/issues/9"],
        changeSummary: "Added the edge.",
      });
      // An empty or blank body leaves the body as it is.
      assert.equal(edge.outcome === "AMEND" && edge.body, null);
    }
    const follow = parse({
      ...empty,
      class: "C",
      outcome: "FOLLOW_UP",
      steps: [{ text: "Read it.", link: "https://example.com/x", command: "" }],
    });
    assert.deepEqual(follow.outcome === "FOLLOW_UP" && follow.steps, [
      { text: "Read it.", link: "https://example.com/x" },
    ]);
  });

  it("rejects a bad class, summary or evidence", () => {
    rejects({ ...base, class: "G", outcome: "RERUN" }, /class must be one of/);
    rejects({ ...base, class: 3, outcome: "RERUN" }, /class must be one of/);
    rejects({ ...base, outcome: "RERUN" }, /class is required/);
    rejects({ ...base, class: "A", outcome: "RERUN", summary: "two\nlines" }, /one line/);
    rejects({ ...base, class: "A", outcome: "RERUN", summary: "" }, /summary/);
    const noEvidence = { ...base, class: "A", outcome: "RERUN", evidence: [] };
    rejects(noEvidence, /evidence is required/);
    rejects(
      { ...base, class: "A", outcome: "RERUN", evidence: [""] },
      /evidence must be/,
    );
    rejects({ ...base, class: "A", outcome: "OTHER" }, /outcome must be one of/);
  });

  it("rejects an outcome with a class it does not take", () => {
    for (const kind of ["D", "E", "F"]) {
      rejects({ ...base, class: kind, outcome: "RERUN" }, /RERUN does not take class/);
    }
    rejects(
      { ...base, class: "E", outcome: "AMEND", body: "x", changeSummary: "s" },
      /AMEND does not take class E/,
    );
    rejects({ ...base, class: "D", outcome: "DECIDE", options }, /DECIDE does not take/);
  });

  it("accepts Rerun below 3 automatic steps and rejects it at 3 (R4.42)", () => {
    const rerun = { ...base, class: "A", outcome: "RERUN" };
    for (const steps of [0, 1, 2]) {
      assert.equal(parse(rerun, { ...context, steps }).outcome, "RERUN");
    }
    const used = { ...context, steps: 3 };
    rejects(rerun, /used its 3 automatic reruns/, used);
    assert.equal(
      parse({ ...base, class: "E", outcome: "DECIDE", options }, used).outcome,
      "DECIDE",
    );
  });

  it("rejects Amend after one automatic step (R4.47)", () => {
    const amend = {
      ...base,
      class: "D",
      outcome: "AMEND",
      blockedBy: ["https://github.com/acme/app/issues/9"],
      changeSummary: "s",
    };
    assert.equal(parse(amend).outcome, "AMEND");
    rejects(amend, /already received/, { ...context, steps: 1 });
  });

  it("scripts a rerun until the cause used its reruns, then a follow-up", () => {
    const url = "https://github.com/acme/app/issues/1";
    for (const steps of [0, 2]) {
      assert.equal(defaultRepairResult(steps, url).outcome, "RERUN");
    }
    assert.equal(defaultRepairResult(3, url).outcome, "FOLLOW_UP");
  });

  it("rejects an amendment that is empty, malformed or drops the origin line", () => {
    const amend = { ...base, class: "D", outcome: "AMEND", changeSummary: "s" };
    rejects({ ...amend, body: null }, /needs a body or a blockedBy/);
    for (const body of ["", "  \n"]) {
      rejects({ ...amend, body, blockedBy: [] }, /needs a body or a blockedBy/);
    }
    rejects({ ...amend, body: 3 }, /body must be a string/);
    rejects(
      { ...amend, body: null, blockedBy: ["#9"] },
      /blockedBy must hold Issue URLs/,
    );
    rejects({ ...amend, body: null, blockedBy: "x" }, /blockedBy must be a list/);
    rejects({ ...amend, body: "Body without it." }, /keep every Origin: line/);
    rejects({ ...amend, body: "x", changeSummary: "" }, /changeSummary/);
    rejects({ ...amend, body: "x", options }, /options is not used by outcome "AMEND"/);
  });

  it("rejects 1 or 5 options, two recommended, or a bad option", () => {
    const decide = { ...base, class: "E", outcome: "DECIDE" };
    rejects({ ...decide, options: [options[0]] }, /2 to 4 options/);
    rejects(
      { ...decide, options: [...options, ...options, options[1]] },
      /2 to 4 options/,
    );
    rejects(
      { ...decide, options: [options[0], { ...options[1], recommended: true }] },
      /exactly one option/,
    );
    rejects(
      {
        ...decide,
        options: [options[0], { ...options[1], recommended: false }].map((o) => ({
          ...o,
          recommended: false,
        })),
      },
      /exactly one option/,
    );
    rejects(
      { ...decide, options: [options[0], { ...options[1], recommended: "no" }] },
      /options\[1\]\.recommended must be true or false/,
    );
    rejects({ ...decide, options: [options[0], { ...options[1], title: "" }] }, /title/);
    rejects({ ...decide, options: "x" }, /options must be a list of objects/);
    rejects({ ...decide, options: [1, 2] }, /options must be a list of objects/);
    rejects(
      { ...decide, options: [options[0], { ...options[1], recommended: null }] },
      /recommended: true or false/,
    );
  });

  it("rejects steps without a link or command, bad links, bug report mismatches", () => {
    const follow = { ...base, class: "F", outcome: "FOLLOW_UP" };
    rejects({ ...follow, steps: [] }, /steps is required/);
    rejects({ ...follow, steps: [{ text: "Do it." }] }, /a link or a command/);
    rejects(
      { ...follow, steps: [{ text: "Do it.", link: "javascript:x" }] },
      /https URL/,
    );
    rejects({ ...follow, steps: [{ text: "", command: "x" }] }, /text/);
    rejects(
      { ...follow, steps: [step], bugReport: { title: "t", body: "b" } },
      /only for class B/,
    );
    rejects({ ...follow, class: "B", steps: [step] }, /class B needs a bugReport/);
    rejects(
      { ...follow, class: "B", steps: [step], bugReport: { title: "t", body: "" } },
      /body/,
    );
  });
});

describe("parseIssueAmendment", () => {
  it("reads a blank body as the body left as it is", () => {
    const result = { body: "  \n", changeSummary: "No change." };
    assert.deepEqual(parseIssueAmendment(result, context.body, true), {
      body: null,
      blockedBy: [],
      changeSummary: "No change.",
    });
  });
});
