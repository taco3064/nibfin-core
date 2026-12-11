// The structure a Proposal holds, the ids a version may add and the difference of two.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  applyBatch,
  checkStructure,
  checkTransition,
  diffProposals,
  type Edit,
  limits,
  plainSection,
  type Proposal,
  type RuleBlock,
  type Section,
} from "./model.ts";

const rule = (id: string, text = "x", deleted = false): RuleBlock =>
  ({ kind: "rule", id, text, deleted });

const section = (
  number: number | null,
  blocks: Section["blocks"] = [],
  title = `s${number}`,
): Section => ({ number, title, blocks, records: [] });

const of = (...sections: Section[]): Proposal => ({ sections });

describe("the structure", () => {
  const refused: Array<[string, Proposal, RegExp]> = [
    ["a bad number", of(section(1.5)), /1\.5 is not a section number/],
    ["a number twice", of(section(1), section(1)), /section 1 appears twice/],
    ["a blank title", of(section(1, [], " ")), /needs a title/],
    ["a numbered title", of(section(null, [], "2. x")), /may not be titled 2\. x/],
    ["a bad id", of(section(1, [rule("R1.0")])), /is not R<section>/],
    ["a rule without a number", of(section(null, [rule("R1.1")])), /without a number/],
    ["a rule elsewhere", of(section(2, [rule("R1.1")])), /rule R1\.1 is in section 2/],
    ["a rule of two lines", of(section(1, [rule("R1.1", "a\nb")])), /one line/],
    ["a live (deleted)", of(section(1, [rule("R1.1", "(deleted)")])), /start with/],
    ["an id twice", of(section(1, [rule("R1.1"), rule("R1.1")])), /appears twice/],
    ["a bad info", of(section(1, [{ kind: "code", info: "`", text: "" }])), /info/],
    ["a CR in code", of(section(1, [{ kind: "code", info: "", text: "\r" }])),
      /code block may not hold/],
    ["a blank paragraph line", of(section(1, [{ kind: "text", text: "a\n\nb" }])),
      /no blank line/],
    ["a heading as text", of(section(1, [{ kind: "text", text: "## x" }])),
      /read as structure/],
    ["a bad record", { sections: [{ ...section(1), records: [
      { kind: "text", text: "- R1.1 x" }] }] }, /read as structure/],
  ];
  for (const [what, proposal, reason] of refused) {
    it(`refuses ${what}`, () => {
      assert.match(checkStructure(proposal).join("\n"), reason);
    });
  }

  const text = { kind: "text", text: "t" };
  const malformed: Array<[string, unknown, unknown, RegExp]> = [
    ["a rule in the records", [], [rule("R1.9")], /one of text, code, not rule/],
    ["an unknown kind", [{ kind: "table", text: "t" }], [], /not table/],
    ["an unknown kind of record", [], [{ kind: "table", text: "t" }], /not table/],
    ["a block that is no object", [null], [], /not undefined/],
    ["a rule id that is no string", [{ ...rule("R1.1"), id: ["R1.1"] }], [],
      /the id of a rule block must be a string/],
    ["a mark that is no boolean", [{ ...rule("R1.1"), deleted: "no" }], [],
      /true or false/],
    ["code without info", [{ kind: "code", text: "c" }], [],
      /the info of a code block must be a string/],
    ["a paragraph without text", [], [{ kind: "text" }],
      /the text of a text block must be a string/],
    ["records that are no list", [], text, /records of a section must be a list/],
  ];
  for (const [what, blocks, records, reason] of malformed) {
    it(`refuses ${what}`, () => {
      const bad = { ...section(1), blocks, records } as Section;
      assert.match(checkStructure(of(bad)).join("\n"), reason);
    });
  }

  it("refuses a title that is no string", () => {
    const bad = { ...section(1), title: 5 } as unknown as Section;
    assert.match(checkStructure(of(bad)).join("\n"), /needs a title/);
  });

  it("names each size limit", () => {
    const big = "x".repeat(limits.blockBytes + 1);
    const many = Array.from({ length: limits.rulesPerSection + 1 },
      (_, i) => rule(`R1.${i + 1}`));
    const reasons = checkStructure(of(
      section(1, many, big),
      section(2, [{ kind: "text", text: big }]),
      ...Array.from({ length: limits.sections }, (_, i) => section(i + 3)),
    )).join("\n");
    assert.match(reasons, /limit of 100 sections/);
    assert.match(reasons, /limit of 1000 rules per section/);
    assert.match(reasons, /a section title is larger than the 16384 byte block limit/);
    assert.match(reasons, /a paragraph is larger than/);
  });

  it("keeps only the fields of the format", () => {
    const extra = { extra: 1 };
    const found = plainSection({
      ...section(1),
      blocks: [
        { ...rule("R1.1"), ...extra },
        { kind: "text", text: "t", ...extra },
      ],
      records: [{ kind: "code", info: "", text: "c", ...extra }],
    });
    assert.ok(!JSON.stringify(found).includes("extra"));
  });
});

describe("the transition", () => {
  const before = of(
    section(1, [rule("R1.2"), rule("R1.4", "x", true)]),
    section(2),
    section(null),
  );

  it("lets a first version hold any ids and gaps", () => {
    assert.deepEqual(checkTransition(undefined, before), []);
  });

  it("keeps every id, mark and section that holds rules", () => {
    const next = of(section(3, [rule("R3.1")]), section(1, [rule("R1.4")]));
    assert.deepEqual(checkTransition(before, next), [
      "rule R1.2 may not be removed; mark it deleted",
      "rule R1.4 is deleted and cannot be restored",
    ]);
    assert.match(checkTransition(before, of(section(2))).join("\n"),
      /section 1 holds rules and cannot be removed or renumbered/);
  });

  it("takes new ids only above the highest, so no gap is filled", () => {
    const kept = before.sections[0].blocks;
    const next = of(section(1, [...kept, rule("R1.3"), rule("R1.5")]));
    assert.deepEqual(checkTransition(before, next),
      ["rule R1.3 is not above the section's highest number"]);
  });
});

describe("the edits", () => {
  const start = of(
    section(1, [rule("R1.1"), rule("R1.3", "x", true)]),
    section(null, [], "Notes"),
  );

  it("adds, sets and removes sections and rules", () => {
    const { next, reasons } = applyBatch(start, [
      { kind: "addSection", number: 2, title: "Two", at: 0 },
      { kind: "addRule", section: 0, text: "a" },
      { kind: "addRule", section: 0, text: "b", at: 0 },
      { kind: "addRule", section: 1, text: "c" },
      { kind: "editRule", id: "R1.1", text: "y" },
      { kind: "deleteRule", id: "R1.4" },
      { kind: "removeSection", section: 2 },
      {
        kind: "editSection",
        section: 1,
        title: "One",
        blocks: [
          { kind: "rule", id: "R1.4" },
          { kind: "text", text: "between" },
          { kind: "rule", id: "R1.1" },
          { kind: "rule", id: "R1.3" },
        ],
        records: [{ kind: "text", text: "why" }],
      },
      { kind: "addSection", number: null, title: "End" },
      { kind: "editSection", section: 2, number: 5 },
    ]);
    assert.deepEqual(reasons, []);
    assert.deepEqual(next.sections.map(({ number }) => number), [2, 1, 5]);
    assert.deepEqual(next.sections[0].blocks.map((b) => b.kind === "rule" && b.id),
      ["R2.2", "R2.1"]);
    assert.deepEqual(next.sections[1].blocks[0], rule("R1.4", "c", true));
    assert.equal(next.sections[1].records.length, 1);
    assert.equal(start.sections.length, 2);
  });

  it("refuses blocks that are no list, and passes over one that is no object", () => {
    const bad = (blocks: unknown) =>
      ({ kind: "editSection", section: 1, blocks }) as Edit;
    assert.match(applyBatch(start, [bad(5)]).reasons.join("\n"), /must be a list/);
    const { next, reasons } = applyBatch(start, [bad([null])]);
    assert.deepEqual(reasons, []);
    assert.match(checkStructure(next).join("\n"), /not undefined/);
    assert.deepEqual(checkTransition(start, next), []);
  });

  const refused: Array<[Edit, RegExp]> = [
    [{ kind: "addSection", number: 4, title: "x", at: 9 }, /no position 9/],
    [{ kind: "editRule", id: "R1.9", text: "y" }, /no rule R1\.9/],
    [{ kind: "deleteRule", id: "R1.3" }, /R1\.3 is deleted/],
    [{ kind: "editSection", section: 7 }, /no section at position 7/],
    [{ kind: "removeSection", section: 0 }, /holds rules/],
    [{ kind: "addRule", section: 1, text: "a" }, /has no number/],
    [{ kind: "addRule", section: 0, text: "a", at: -1 }, /no position -1/],
    [{ kind: "editSection", section: 0, blocks: [] }, /leave out R1\.1, R1\.3/],
    [{
      kind: "editSection",
      section: 0,
      blocks: [{ kind: "rule", id: "R1.1" }, { kind: "rule", id: "R1.1" }],
    }, /to place once/],
  ];
  for (const [edit, reason] of refused) {
    it(`refuses ${JSON.stringify(edit)}`, () => {
      assert.match(applyBatch(start, [edit]).reasons.join("\n"), reason);
    });
  }
});

describe("the difference", () => {
  const from = of(
    section(1, [rule("R1.1"), rule("R1.2")]),
    section(null, [], "Notes"),
    section(null, [], "Notes"),
    section(2, [], "Gone"),
  );

  it("lists ids and the sections whose other content differs", () => {
    const to = of(
      section(1, [rule("R1.1", "y"), rule("R1.2", "x", true), rule("R1.3")]),
      section(null, [], "Notes"),
      section(null, [{ kind: "text", text: "new" }], "Notes"),
      section(3, [], "New"),
    );
    assert.deepEqual(diffProposals(from, to), {
      added: ["R1.3"],
      changed: ["R1.1"],
      deleted: ["R1.2"],
      sections: ["Notes", 3, 2],
    });
    // Backwards, an added rule goes and a deleted one comes back.
    const back = diffProposals(to, from);
    assert.deepEqual(back.deleted, ["R1.3"]);
    assert.deepEqual(back.changed, ["R1.1", "R1.2"]);
  });

  it("sees moved rules and sections as content", () => {
    const [one, ...rest] = from.sections;
    const swapped = of(section(1, [rule("R1.2"), rule("R1.1")]), ...rest);
    assert.deepEqual(diffProposals(from, swapped).sections, [1]);
    const moved = of(...rest, one);
    assert.ok(diffProposals(from, moved).sections.includes(1));
    assert.deepEqual(diffProposals(from, from).sections, []);
  });
});

describe("edits from outside", () => {
  const start: Proposal = {
    sections: [{ number: 1, title: "A", blocks: [], records: [] }],
  };
  const reasonsOf = (edit: unknown) => applyBatch(start, [edit as Edit]).reasons;

  it("refuses an unknown kind, a missing field and a mistyped one", () => {
    for (const [edit, pattern] of [
      [null, /edit 1: an edit is one of/],
      [{ kind: "toString", section: 0 }, /not toString/],
      [{ section: 0 }, /not undefined/],
      [{ kind: "addSection", title: "B" }, /number of addSection/],
      [{ kind: "editSection", section: 0, title: null }, /title of editSection/],
      [{ kind: "editSection", section: 0, records: {} }, /records of editSection/],
      [{ kind: "removeSection", section: "0" }, /section of removeSection/],
      [{ kind: "addRule", section: 0, text: "x", at: 0.5 }, /at of addRule/],
      [{ kind: "addRecord", section: 0, block: null }, /block of addRecord/],
    ] as const) {
      assert.match(reasonsOf(edit).join("\n"), pattern);
    }
  });

  it("adds a record at its place", () => {
    const record = (text: string, at?: number): Edit =>
      ({ kind: "addRecord", section: 0, block: { kind: "text", text }, at });
    const { next, reasons } =
      applyBatch(start, [record("b"), record("a", 0), record("c")]);
    assert.deepEqual(reasons, []);
    assert.deepEqual(next.sections[0].records.map((block) => block.text),
      ["a", "b", "c"]);
    assert.match(applyBatch(start, [record("x", 5)]).reasons[0], /no position 5/);
  });
});
