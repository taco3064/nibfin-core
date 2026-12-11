import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { acceptorSections, writerSections } from "./deliver-prompts.ts";

const sources = {
  issueUrl: "https://github.com/acme/app/issues/1",
  title: "Widget",
  body: "",
  shape: "## Plan",
  shapeVersion: "1000.1",
};

/** The Delivery mode text of the Writer and of the Acceptor. */
function modes(delivery: "traditional" | "verify-after-merge", checks?: string[]) {
  const input = { delivery, checks, sources, base: "main", fix: undefined };
  const writer = writerSections({
    ...input,
    issue: 1,
    branch: "nibfin/issue-1",
    openPullUrl: undefined,
    defects: undefined,
  });
  return [writer, acceptorSections({ ...input, diff: "" })].map(
    (sections) => sections.find((section) => section.title === "Delivery mode")!.body,
  );
}

describe("the declared checks in the Deliver prompts", () => {
  it("lists them in order for both roles", () => {
    for (const body of modes("verify-after-merge", ["go vet ./...", "gofmt -l ."])) {
      assert.match(body, /```sh\ngo vet \.\/\.\.\.\n```\n\n```sh\ngofmt -l \.\n```/);
      assert.match(body, /only if one of these commands installs them/);
    }
  });

  it("says when none are declared", () => {
    for (const body of modes("verify-after-merge")) {
      assert.match(body, /declares no `checks` in `\.nibfin\/settings\.json`/);
    }
  });

  it("leaves the traditional mode's text as it is", () => {
    for (const body of modes("traditional", ["npm run lint"])) {
      assert.doesNotMatch(body, /checks|npm run lint/);
    }
  });
});
