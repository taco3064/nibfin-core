import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  nibfinRunTitle,
  parseStageRunTitle,
  stageRunStages,
} from "./nibfin-workflows.ts";

const app = { owner: "acme", repo: "app" };

describe("parseStageRunTitle", () => {
  it("reads back every stage title nibfinRunTitle writes", () => {
    for (const stage of stageRunStages) {
      assert.deepEqual(parseStageRunTitle(nibfinRunTitle(app, 815, stage)), {
        repo: app,
        issue: 815,
        stage,
      });
    }
    const dotted = { owner: "my-org", repo: "lib.js_2" };
    assert.deepEqual(parseStageRunTitle(nibfinRunTitle(dotted, 1, "deliver")), {
      repo: dotted,
      issue: 1,
      stage: "deliver",
    });
  });

  it("rejects every other title", () => {
    for (const title of [
      "Nibfin · acme/app@main · route",
      "Nibfin · acme/app@0123abc · route",
      "Nibfin · acme/app#1 · route after 46035624174",
      "Nibfin · acme/app#1 · wake",
      "Nibfin · acme/app#1 · e2e notify",
      "Nibfin · acme/app · runner request",
      "Nibfin · acme/app#01 · deliver",
      "Nibfin · acme/app#x · deliver",
      "Nibfin · acme/app#1 · Deliver",
      " Nibfin · acme/app#1 · deliver",
      "Nibfin · acme/a pp#1 · deliver",
      "Nibfin · acme#1 · deliver",
      "",
    ]) {
      assert.equal(parseStageRunTitle(title), undefined, title);
    }
    assert.equal(parseStageRunTitle(null), undefined);
    assert.equal(parseStageRunTitle(undefined), undefined);
  });
});
