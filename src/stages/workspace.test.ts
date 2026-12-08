import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { requireSame } from "./workspace.ts";

// `requireClean` makes a run start from an empty listing, so only a direct call can
// reach the removed (`-`) side of the comparison.
describe("requireSame", () => {
  it("lists added and removed entries", () => {
    const before = { head: "0", entries: ["?? kept.txt", "?? gone.txt"] };
    const after = { head: "0", entries: ["?? kept.txt", "?? new.txt"] };

    assert.throws(() => requireSame(before, after, "Reviewer"), {
      code: "STAGE_WORKSPACE_MODIFIED",
      message: "Reviewer changed the workspace:\n+ ?? new.txt\n- ?? gone.txt",
    });
  });
});
