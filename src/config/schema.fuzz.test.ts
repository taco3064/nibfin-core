import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fc from "fast-check";
import { ConfigError } from "./errors.ts";
import { parseNibfinConfig } from "./schema.ts";

const skillNames = ["accept", "deliver", "scope", "shape"];

/** The text gives a config of three objects, or a `ConfigError` `CONFIG_INVALID`. */
function parsesOrRejects(text: string) {
  try {
    const config = parseNibfinConfig(text, skillNames);
    for (const part of [config.tools, config.skills, config.models]) {
      assert.equal(typeof part, "object");
      assert.notEqual(part, null);
    }
  } catch (error) {
    assert.ok(error instanceof ConfigError, String(error));
    assert.equal(error.code, "CONFIG_INVALID");
  }
}

const field = (valid: fc.Arbitrary<unknown>) => fc.oneof(valid, fc.jsonValue());

const settings = fc.record(
  {
    tools: field(fc.record(
      { node: fc.constantFrom("26", "24.1.0", "x") },
      { requiredKeys: [] },
    )),
    skills: field(fc.dictionary(
      fc.constantFrom("accept", "deliver", "other"),
      fc.record(
        { mode: fc.constantFrom("extend", "override", "x"), path: fc.string() },
        { requiredKeys: [] },
      ),
    )),
    models: field(fc.dictionary(fc.string(), fc.string())),
    waitForCi: field(fc.boolean()),
    verify: field(fc.record({ waitForCi: fc.boolean() }, { requiredKeys: [] })),
    checks: field(fc.array(fc.string())),
    offlineRequeueMinutes: field(fc.integer()),
    stray: fc.jsonValue(),
  },
  { requiredKeys: [] },
);

describe("parseNibfinConfig fuzz", () => {
  it("gives a config or CONFIG_INVALID for any text", () => {
    fc.assert(fc.property(fc.string(), parsesOrRejects), { seed: 1243, numRuns: 300 });
  });

  it("does the same for the JSON text of any value", () => {
    fc.assert(
      fc.property(fc.jsonValue(), (value) => parsesOrRejects(JSON.stringify(value))),
      { seed: 1244, numRuns: 300 },
    );
  });

  it("does the same for a settings object with fields of any type", () => {
    fc.assert(
      fc.property(settings, (value) => parsesOrRejects(JSON.stringify(value))),
      { seed: 1245, numRuns: 500 },
    );
  });
});
