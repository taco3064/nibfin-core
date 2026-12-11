// Pages of a Proposal: each within its budget, and together exactly what was asked.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { WorkerError } from "../http.ts";
import { byteLength, type Proposal, type Section } from "./model.ts";
import {
  type Cursor,
  diffTexts,
  itemPage,
  matchesOf,
  pageBytes,
  parseCursor,
  type SectionChoice,
  sectionPage,
  textPage,
  versionsWithin,
} from "./pages.ts";
import type { Version } from "./store.ts";

const long = "y".repeat(10_000);

const section = (number: number, rules: number, records = 0): Section => ({
  number,
  title: `Section ${number}`,
  blocks: Array.from({ length: rules }, (_, i) =>
    ({ kind: "rule", id: `R${number}.${i + 1}`, text: long, deleted: false })),
  records: Array.from({ length: records }, (_, i) =>
    ({ kind: "text", text: `${i} ${long}` })),
});

/** Every page of the chosen sections. */
function pages(proposal: Proposal, choices?: SectionChoice[]) {
  const found = [];
  let cursor: Cursor | undefined;
  do {
    const page = sectionPage(proposal, 3, choices, cursor);
    found.push(page.sections);
    cursor = page.next === undefined ? undefined : parseCursor(page.next, 3);
  } while (cursor !== undefined);
  return found;
}

describe("pages of sections", () => {
  it("hold whole sections and split one larger than a page", () => {
    const proposal = {
      sections: [section(1, 2), section(2, 3), section(3, 6, 6), section(4, 1)],
    };
    const found = pages(proposal);
    assert.ok(found.length > 3);
    for (const page of found) {
      assert.ok(byteLength(JSON.stringify(page)) <= pageBytes + 100);
    }
    const all = found.flat();
    assert.deepEqual([...new Set(all.map(({ position }) => position))], [0, 1, 2, 3]);
    const parts = all.filter(({ position }) => position === 2);
    assert.ok(parts.length > 1 && parts.every(({ partial }) => partial));
    assert.deepEqual(parts.flatMap(({ blocks }) => blocks),
      proposal.sections[2].blocks);
    assert.deepEqual(parts.flatMap(({ records }) => records),
      proposal.sections[2].records);
  });

  it("take the chosen sections in order and name the missing ones", () => {
    const proposal = { sections: [section(1, 1), section(2, 1)] };
    const page = sectionPage(proposal, 1, [2, { position: 0 }, 2, 9], undefined);
    assert.deepEqual(page.sections.map(({ number }) => number), [1, 2]);
    assert.deepEqual(page.missing, [9]);
  });
});

describe("other pages", () => {
  it("hold at least one item and no more than asked", () => {
    const huge = "x".repeat(pageBytes + 1);
    assert.deepEqual(itemPage([huge, "b"], 1, 0), { items: [huge], next: "1.1.0" });
    assert.deepEqual(itemPage(["a", "b", "c"], 1, 1, 1),
      { items: ["b"], next: "1.2.0" });
    assert.deepEqual(itemPage([], 1, 0), { items: [] });
  });

  it("slice an export at line ends, and a longer line between characters", () => {
    const line = `${"é".repeat(1000)}\n`;
    const text = line.repeat(30) + "a" + "😀".repeat(20_000) + "€\n";
    let joined = "";
    let start = 0;
    for (;;) {
      const page = textPage(text, 1, start);
      assert.ok(byteLength(page.markdown) <= pageBytes);
      assert.ok(page.markdown.isWellFormed());
      joined += page.markdown;
      if (page.next === undefined) {
        break;
      }
      start = parseCursor(page.next).item;
    }
    assert.equal(joined, text);
    assert.ok(textPage(text, 1, 0).markdown.endsWith("\n"));
  });

  it("refuse a cursor that is not one", () => {
    for (const [cursor, version] of [["x"], ["1.2"], ["1.0.0", 2]] as const) {
      assert.throws(() => parseCursor(cursor, version),
        (error: WorkerError) => error.code === "CURSOR_INVALID");
    }
  });

  it("trim a page of versions to the budget", () => {
    const ids = Array.from({ length: 2000 }, (_, i) => `R1.${i}`);
    const versions = [1, 2, 3, 4, 5].map((n) => ({ n, added: ids }) as Version);
    const page = versionsWithin({ versions });
    assert.ok(page.versions.length < 5);
    assert.equal(page.next, page.versions.length + 1);
    const small = { versions: [], next: 7 };
    assert.equal(versionsWithin(small), small);
  });

  it("search without regard to case and stop texts at the budget", () => {
    const from = { sections: [section(1, 6)] };
    assert.equal(matchesOf(from, "YYY").length, 6);
    const ids = from.sections[0].blocks.map((_, i) => `R1.${i + 1}`);
    const found = diffTexts(from, from,
      { added: [], changed: ids, deleted: [], sections: [] });
    assert.equal(found.texts_complete, false);
    assert.equal(found.texts.length, 2);
  });
});
