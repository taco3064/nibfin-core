import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fc from "fast-check";
import { parseManifest } from "./publish-manifest.ts";

/** The value gives a manifest or at least one reason, and never throws. */
function isNormal(value: unknown) {
  const found = parseManifest(value);
  if ("reasons" in found) {
    assert.ok(found.reasons.length > 0);
    assert.ok(found.reasons.every((reason) => typeof reason === "string"));
  } else {
    assert.equal(typeof found.manifest.plan, "string");
  }
}

const field = (valid: fc.Arbitrary<unknown>) => fc.oneof(valid, fc.jsonValue());
const key = fc.constantFrom("a", "b", "c", "bad key", "");
const issue = fc.record(
  {
    key: field(key),
    repository: field(fc.constantFrom("acme/app", "acme/lib", "nope")),
    title: field(fc.constantFrom("Add it", "Fix it", " padded ", "")),
    body: field(fc.constantFrom(
      "Do it",
      "Needs {{a}}\r\nmore",
      "Plan: x",
      "Needs {{b}}",
      "",
    )),
    assignees: field(fc.array(fc.constantFrom("ann", "bob", "!"), { maxLength: 3 })),
    manual: field(fc.boolean()),
  },
  { requiredKeys: [] },
);
const edge = fc.record(
  {
    blocked: field(key),
    blocked_by: field(fc.oneof(key, fc.constantFrom("acme/app#1", "x/y#z"))),
  },
  { requiredKeys: [] },
);
const manifest = fc.record(
  {
    plan: field(fc.constantFrom("plan-1", "bad plan", "")),
    conclusion: field(fc.constantFrom("Done", "  ", "")),
    issues: field(fc.array(issue, { maxLength: 12 })),
    edges: field(fc.array(fc.oneof(edge, fc.jsonValue()), { maxLength: 6 })),
  },
  { requiredKeys: [] },
);

describe("parseManifest fuzz", () => {
  it("gives a manifest or reasons for any JSON value", () => {
    fc.assert(fc.property(fc.jsonValue(), isNormal), { seed: 1243, numRuns: 300 });
  });

  it("does the same for objects shaped like a manifest", () => {
    fc.assert(fc.property(manifest, isNormal), { seed: 1244, numRuns: 1000 });
  });
});
