import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fc from "fast-check";
import { readRulesLine, rulesLabel } from "./rules-line.ts";

function isNormal(body: string) {
  const found = readRulesLine(body);
  switch (found.kind) {
    case "missing":
    case "several":
      break;
    case "malformed":
      assert.ok(found.line.startsWith(rulesLabel));
      break;
    case "ok":
      assert.equal(new Set(found.ids).size, found.ids.length);
      for (const id of found.ids) {
        assert.match(id, /^R\d+\.\d+$/);
      }
      break;
    default:
      assert.fail("an unknown kind");
  }
}

const id = fc.tuple(fc.nat(99), fc.nat(99)).map(([a, b]) => `R${a}.${b}`);
const rulesText = fc.oneof(
  fc.array(id, { maxLength: 4 }).map((ids) => ids.join(", ")),
  fc.constant("none"),
  fc.string(),
);
const rulesLine = rulesText.map((text) => `${rulesLabel} ${text}`);
const body = fc.tuple(
  fc.array(fc.string(), { maxLength: 4 }),
  fc.array(rulesLine, { maxLength: 2 }),
  fc.constantFrom("\n", "\r\n", "\r"),
).map(([lines, rules, eol]) => [...lines, ...rules].join(eol));

describe("readRulesLine fuzz", () => {
  it("never throws and gives one of four results for any text", () => {
    fc.assert(fc.property(fc.string(), isNormal), { seed: 1243, numRuns: 300 });
  });

  it("does the same for bodies with rules lines", () => {
    fc.assert(fc.property(body, isNormal), { seed: 1244, numRuns: 500 });
  });
});
