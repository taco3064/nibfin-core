import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isPlanGated } from "./plan-gated.ts";

describe("isPlanGated", () => {
  it("takes only a 403 that names the plan", () => {
    const message = "Upgrade to GitHub Pro or make this repository public to enable.";
    assert.equal(isPlanGated(403, message), true);
    assert.equal(isPlanGated(403, "Make this repository public."), true);
    assert.equal(isPlanGated(404, message), false);
    assert.equal(isPlanGated(403, "Resource not accessible by integration"), false);
    assert.equal(isPlanGated(403, undefined), false);
  });
});
