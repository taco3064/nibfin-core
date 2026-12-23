import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fc from "fast-check";
import { StageError } from "./errors.ts";
import { parseScript, scriptedRoles } from "./scripted.ts";

/** The body gives no script, a script, or `STAGE_INPUT_INVALID`. */
function isNormal(body: string) {
  try {
    const script = parseScript(body);
    assert.ok(script === undefined || script instanceof Map);
  } catch (error) {
    assert.ok(error instanceof StageError, String(error));
    assert.equal(error.code, "STAGE_INPUT_INVALID");
  }
}

const fenced = (json: string) => `text\n\`\`\`nibfin-script\n${json}\n\`\`\`\n`;
const field = (valid: fc.Arbitrary<unknown>) => fc.oneof(valid, fc.jsonValue());
const reset = fc.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);

const roleScript = fc.record(
  {
    delay: field(fc.integer({ min: 0, max: 4000 })),
    result: field(fc.dictionary(fc.string(), fc.jsonValue())),
    fail: field(fc.record(
      {
        code: fc.constantFrom("AGENT_USAGE_LIMIT", "AGENT_FAILED", "x"),
        reset: fc.oneof(reset, fc.string()),
      },
      { requiredKeys: [] },
    )),
    files: field(fc.dictionary(
      fc.constantFrom("a.txt", "dir/b.txt", "../c", ".git/d", "", "e//f"),
      fc.string(),
    )),
    stray: fc.jsonValue(),
  },
  { requiredKeys: [] },
);
const script = fc.dictionary(
  fc.oneof(fc.constantFrom(...scriptedRoles), fc.string()),
  fc.oneof(roleScript, fc.jsonValue()),
);

describe("parseScript fuzz", () => {
  it("gives a result or STAGE_INPUT_INVALID for any text", () => {
    fc.assert(fc.property(fc.string(), isNormal), { seed: 1243, numRuns: 300 });
  });

  it("does the same for fenced blocks of any JSON", () => {
    const blocks = fc.array(fc.jsonValue().map((v) => fenced(JSON.stringify(v))), {
      maxLength: 2,
    }).map((list) => list.join("\n"));
    fc.assert(fc.property(blocks, isNormal), { seed: 1244, numRuns: 300 });
  });

  it("does the same for scripts shaped like the real format", () => {
    fc.assert(
      fc.property(script, (value) => isNormal(fenced(JSON.stringify(value)))),
      { seed: 1245, numRuns: 500 },
    );
  });
});
