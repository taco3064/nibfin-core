import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fakeWorld } from "../github/fake-world.test.ts";
import { GitHubError, type IssueSnapshot } from "../github/index.ts";
import {
  maxNamedIssues,
  namedIssueRefs,
  namedRuns,
  readScopeSources,
  scopeSections,
  unreadableReason,
} from "./scope-sources.ts";

describe("namedRuns", () => {
  it("finds every run URL once, in the order it first appears", () => {
    const text = [
      "[run](https://github.com/acme/app.js/actions/runs/12/job/3?pr=1)",
      "https://github.com/Acme/App.js/actions/runs/12/attempts/2",
      "https://github.com/a-b/c_d/actions/runs/5",
      "not a run: https://github.com/acme/app/actions/runs/x",
      "https://github.com/acme/app/actions/runs/012",
    ].join("\n");
    assert.deepEqual(namedRuns(text), [
      {
        owner: "acme",
        repo: "app.js",
        runId: 12,
        url: "https://github.com/acme/app.js/actions/runs/12",
      },
      {
        owner: "a-b",
        repo: "c_d",
        runId: 5,
        url: "https://github.com/a-b/c_d/actions/runs/5",
      },
      {
        owner: "acme",
        repo: "app",
        runId: 12,
        url: "https://github.com/acme/app/actions/runs/12",
      },
    ]);
  });
});

describe("namedIssueRefs", () => {
  it("finds Issue URLs and #<n> once each, in the order they first appear", () => {
    const text = [
      "- #12",
      "(https://github.com/Other/lib.js/issues/3#issuecomment-4), #7.",
      "https://github.com/acme/app/issues/12",
      "https://github.com/other/LIB.js/issues/3",
      "not these: other/lib#5 &#39; ##6 #8a #0 #1234567890",
      "https://github.com/acme/app/pull/9#10",
    ].join("\n");
    assert.deepEqual(
      namedIssueRefs(text, "acme/app").map((ref) => ref.url),
      [
        "https://github.com/acme/app/issues/12",
        "https://github.com/Other/lib.js/issues/3",
        "https://github.com/acme/app/issues/7",
      ],
    );
  });
});

describe("the Issues the request names", () => {
  const request = { owner: "acme", repo: "app", number: 1 };
  const url = (number: number) => `https://github.com/acme/app/issues/${number}`;

  async function sectionOf(body: string) {
    const world = fakeWorld();
    world.add({ repo: "app", number: 1, title: "Verification failed", body });
    world.add({
      repo: "app",
      number: 2,
      title: "Secret title",
      state: "closed",
      stateReason: "completed",
      labels: ["delivered"],
      assignees: ["mika", "taco"],
    });
    world.add({ repo: "app", number: 3 });
    world.add({ repo: "app", number: 4, pullRequest: true });
    const snapshot = {
      issue: { ...request, url: url(1), assignees: [] },
    } as unknown as IssueSnapshot;
    const client = world.github.client;
    const sources = await readScopeSources(client, snapshot, (text) => text);
    const found = scopeSections(sources).find(
      (section) => section.title === "Issues the request names",
    );
    return found?.body;
  }

  it("lists delivery, state and first Assignee, or why one was not read", async () => {
    const body = await sectionOf("Merged: #2 #3 #4 #99, from #1.");
    assert.equal(
      body,
      [
        `- ${url(2)}: delivered; state: closed (completed); first Assignee: mika`,
        `- ${url(3)}: not delivered; state: open; first Assignee: none`,
        `- ${url(4)}: a pull request, not an Issue`,
        `- ${url(99)}: unreadable: read acme/app#99: read failed (GraphQL NOT_FOUND: ` +
          "Could not resolve to an issue numbered 99.)",
      ].join("\n"),
    );
  });

  it("reads only the first ones and lists the rest as not read", async () => {
    const refs = Array.from(
      { length: maxNamedIssues + 1 },
      (_, index) => `#${index + 2}`,
    );
    const lines = (await sectionOf(refs.join(" ")))!.split("\n");
    assert.equal(lines.length, maxNamedIssues + 1);
    assert.equal(
      lines.at(-1),
      `- ${url(maxNamedIssues + 2)}: not read: the request names more than ` +
        `${maxNamedIssues} Issues; Core reads the first ${maxNamedIssues}`,
    );
  });

  it("has no section without a named Issue", async () => {
    assert.equal(await sectionOf("Nothing named."), undefined);
  });
});

describe("unreadableReason", () => {
  it("leaves a failure that is not a GitHubError to the caller", () => {
    assert.equal(unreadableReason(new Error("broke"), (text) => text), undefined);
  });

  it("redacts the reason", () => {
    const cause = { status: 404, response: { data: { message: "No ghs_x here" } } };
    const error = new GitHubError("GITHUB_READ_FAILED", "read jobs", cause);
    assert.equal(
      unreadableReason(error, (text) => text.replace("ghs_x", "***")),
      "read jobs: read failed (HTTP 404: No *** here)",
    );
  });
});
