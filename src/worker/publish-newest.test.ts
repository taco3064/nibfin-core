// `publish_plan` and `publish_apply` against a GitHub whose listing and search do not
// yet return Issues it already answers by number.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import "./fake-cloudflare.test.ts";
import { FakePublishGitHub, token, toolContext } from "./fake-publish.test.ts";
import { requiredSections } from "../github/publish-steps.ts";

const { publishApply, publishPlan } = await import("./mcp-publish.ts");

let logMock: ReturnType<typeof mock.method>;
beforeEach(() => {
  logMock = mock.method(console, "log", () => {});
});
afterEach(() => logMock.mock.restore());

const body = [
  ...requiredSections.map((name) => `## ${name}\n\ntext`),
  "Proposal rules: none",
].join("\n\n");

const planned = (key: string, repository = "acme/app") =>
  ({ key, repository, title: `Do ${key}`, body, assignees: ["ann"] });

const one = { plan: "p-1", conclusion: "PLAN_READY", issues: [planned("a")] };

const two = {
  plan: "p-1",
  conclusion: "PLAN_READY",
  issues: [planned("api"), planned("web", "acme/web")],
  edges: [{ blocked: "web", blocked_by: "api" }],
};

interface Answer {
  state: string;
  reasons?: Array<{ code: string }>;
  hash?: string;
  left?: string[];
  issues?: Array<{ url: string }>;
  writes?: Array<{ url?: string }>;
}

const plan = async (github: FakePublishGitHub, manifest: object) =>
  await publishPlan(toolContext(github), token, { manifest }) as Answer;

const apply = async (github: FakePublishGitHub, manifest: object, hash: string) =>
  await publishApply(toolContext(github), token, { manifest, hash }) as Answer;

/** Keeps the numbers out of the listing and the search. */
function lag(github: FakePublishGitHub, ...numbers: number[]): void {
  for (const number of numbers) {
    github.unlisted.add(number);
    github.unindexed.add(number);
  }
}

/** The published Issue of `a` as GitHub holds it, not listed or searchable yet. */
function fresh(github: FakePublishGitHub) {
  const issue = github.add("acme/app", {
    title: "Do a", body: `${body}\n\nPlan: p-1`, assignees: ["ann"],
    labels: ["scope"],
  });
  lag(github, issue.number);
  return issue;
}

/** Another user's Issue or pull request that the listing does not show yet. */
function other(github: FakePublishGitHub, pull = false) {
  const issue = github.add("acme/app", { user: 7, pull });
  lag(github, issue.number);
  return issue;
}

const url = (number: number) => `https://github.com/acme/app/issues/${number}`;

/** The preview names the Issue of this number as published, with nothing left. */
async function finds(github: FakePublishGitHub, number: number) {
  const answer = await plan(github, one);
  assert.equal(answer.state, "ready", JSON.stringify(answer));
  assert.deepEqual(answer.left, []);
  assert.equal(answer.writes![0].url, url(number));
}

/** The preview and the write both refuse, and nothing is created. */
async function refuses(github: FakePublishGitHub) {
  const { hash } = await plan(new FakePublishGitHub(), one);
  for (const answer of [await plan(github, one), await apply(github, one, hash!)]) {
    assert.equal(answer.state, "refused", JSON.stringify(answer));
    assert.deepEqual(answer.reasons!.map((reason) => reason.code),
      ["PLAN_LOOKUP_INCOMPLETE"]);
  }
  assert.deepEqual(github.writes(), []);
}

describe("a rerun right after publication", () => {
  it("previews nothing left and applies nothing", async () => {
    const github = new FakePublishGitHub();
    const { hash } = await plan(github, two);
    const first = await apply(github, two, hash!);
    assert.equal(first.state, "published");
    lag(github, ...github.issues.map((issue) => issue.number));
    github.calls = [];
    const preview = await plan(github, two);
    assert.equal(preview.state, "ready", JSON.stringify(preview));
    assert.deepEqual(preview.left, []);
    assert.equal(preview.hash, hash);
    assert.deepEqual(preview.writes!.map((write) => write.url),
      first.issues!.map((issue) => issue.url));
    const again = await apply(github, two, hash!);
    assert.equal(again.state, "published");
    assert.deepEqual(again.issues, first.issues);
    assert.deepEqual(github.writes(), []);
  });

  it("walks past other users' Issues and pull requests", async () => {
    const github = new FakePublishGitHub();
    github.add("acme/app");
    other(github);
    other(github, true);
    await finds(github, fresh(github).number);
  });

  it("walks past a number that answers 404, 410 or elsewhere", async () => {
    for (const gone of ["hidden", "deleted", "moved"] as const) {
      const github = new FakePublishGitHub();
      const before = other(github);
      if (gone === "moved") {
        before.movedTo = "acme/web";
      } else {
        github[gone].add(before.number);
      }
      await finds(github, fresh(github).number);
      // Each of these is an answer at once, not a failure to try again.
      const read = `GET /repos/acme/app/issues/${before.number}`;
      assert.equal(github.calls.filter((call) => call === read).length, 1, gone);
    }
  });

  it("finds an Issue whose create answer was lost", async () => {
    const github = new FakePublishGitHub();
    const { hash } = await plan(github, one);
    github.fail["POST /repos/acme/app/issues"] =
      { status: 502, applied: true, times: 1 };
    lag(github, 1);
    assert.equal((await apply(github, one, hash!)).state, "published");
    assert.equal(github.issues.length, 1);
  });

  it("reports another user's Issue with the plan line that only a number shows",
    async () => {
      const github = new FakePublishGitHub();
      fresh(github).user = 7;
      const answer = await plan(github, one);
      assert.deepEqual(answer.reasons!.map((reason) => reason.code),
        ["PLAN_CONFLICT"]);
    });
});

describe("the reads by number", () => {
  it("cost one page, two numbers and one search for a new plan", async () => {
    const github = new FakePublishGitHub();
    await plan(github, one);
    const reads = github.calls.slice(1, 5);
    assert.deepEqual(reads, [
      "GET /search/issues",
      "GET /repos/acme/app/issues",
      "GET /repos/acme/app/issues/1",
      "GET /repos/acme/app/issues/2",
    ]);
    assert.equal(
      github.calls.filter((call) => /\/issues\/\d+$/.test(call)).length, 2);
  });

  it("never take a walk that ran out of reads for nothing published", async () => {
    const github = new FakePublishGitHub();
    for (let at = 0; at < 20; at += 1) {
      other(github);
    }
    fresh(github);
    await refuses(github);
  });

  it("never take a failed read for nothing published", async () => {
    for (const [key, status] of [
      ["GET /repos/acme/app/issues/1", 500],
      // An answer that is no Issue says nothing about the number.
      ["GET /repos/acme/app/issues/1", 200],
      ["GET /repos/acme/app/issues", 500],
    ] as const) {
      const github = new FakePublishGitHub();
      github.fail[key] = { status };
      await refuses(github);
    }
  });

  it("leave a refused token and a lack of room to the caller", async () => {
    const github = new FakePublishGitHub();
    github.fail["GET /repos/acme/app/issues/1"] = { status: 401 };
    await assert.rejects(plan(github, one), { code: "USER_TOKEN_INVALID" });
    // Room for the sign-in, the search and the page only.
    const answer = await publishPlan(
      toolContext(new FakePublishGitHub(), 47), token, { manifest: one }) as Answer;
    assert.equal(answer.state, "partial");
  });
});
