// The Issues that Deliver keeps redoing: which are counted and in what order, and the
// field, text and descriptions of the views through the MCP endpoint.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import "./fake-cloudflare.test.ts";
import { call, harness, rpc, signedIn } from "./fake-mcp.test.ts";
import type { Reply } from "./fake-worker.test.ts";
import { repeatedLine, repeatedOf } from "./repeated.ts";
import type { Finished, IssueJob, Listed, Status } from "./views.ts";

const { json } = await import("./http.ts");

let logMock: ReturnType<typeof mock.method>;
beforeEach(() => {
  logMock = mock.method(console, "log", () => {});
});
afterEach(() => logMock.mock.restore());

const job = (stage: string, result: string, endedAt = "e"): IssueJob =>
  ({ stage, state: "done", result, host: "box", startedAt: "s", endedAt });

const delivered = (times: number) =>
  Array.from({ length: times }, () => job("deliver", "success"));

/** An Issue as far as the count reads it. */
const item = (
  number: number,
  jobs: IssueJob[] | undefined,
  repo = "ann/app",
  labels = ["scope"],
) => ({ repo, issue: { number, url: `u${number}`, labels, jobs } }) as Listed;

describe("the repeated Issues", () => {
  it("count only successful Deliver jobs, at least two", () => {
    assert.deepEqual(repeatedOf([
      item(1, [
        job("shape", "success", "4"),
        job("deliver", "failed", "3"),
        job("deliver", "success", "2"),
        job("deliver", "success", "1"),
      ]),
      item(2, delivered(1)),
      item(3, [job("deliver", "failed"), job("deliver", "failed")]),
      item(4, [job("deliver", "ISSUE_CLOSED"), job("deliver", "ISSUE_CLOSED")]),
      item(5, ["shape", "review", "repair", "finish", "verify"]
        .flatMap((stage) => [job(stage, "success"), job(stage, "success")])),
      item(6, delivered(2), "ann/app", ["scope", "Delivered"]),
      item(7, delivered(2), "ann/app", ["delivered"]),
      item(8, undefined),
    ]), [
      { repo: "ann/app", number: 1, url: "u1", delivers: 2, lastDeliverEndedAt: "2" },
    ]);
  });

  it("are ordered by count, then repository without case, then number", () => {
    const order = repeatedOf([
      item(9, delivered(2), "zed/lib"),
      item(8, delivered(2), "Bob/app"),
      item(7, delivered(2)),
      item(2, delivered(2)),
      item(5, delivered(3), "zed/lib"),
    ]).map(({ repo, number }) => `${repo}#${number}`);
    assert.deepEqual(order,
      ["zed/lib#5", "ann/app#2", "ann/app#7", "Bob/app#8", "zed/lib#9"]);
  });

  it("are named in one line, only when there are any", () => {
    assert.deepEqual(repeatedLine([]), []);
    assert.deepEqual(
      repeatedLine(repeatedOf([item(7, delivered(2)), item(3, delivered(5))])),
      ["Deliver ended with success repeatedly in 24 h, not delivered: " +
        "ann/app#3 (5 times), ann/app#7 (2 times)."]);
  });
});

const ok = (body: unknown): Reply => ({ status: 200, body });

/** An Issue of `ann/app` as the views' GraphQL query answers it. */
const node = (number: number, ...labels: string[]) => ({
  number,
  title: `T${number}`,
  url: `https://github.com/ann/app/issues/${number}`,
  createdAt: "2026-12-01T00:00:00Z",
  repository: { nameWithOwner: "ann/app", viewerPermission: "ADMIN" },
  labels: { nodes: labels.map((name) => ({ name })) },
  issueDependenciesSummary: { totalBlockedBy: 0 },
  blockedBy: { nodes: [] },
});

const finished = (issue: number, endedAt: number): Finished => ({
  repo: "ann/app",
  issue,
  stage: "deliver",
  host: "box",
  startedAt: 1000,
  endedAt,
  result: "success",
});

const statusOf = (records: Finished[]): Status => ({
  hosts: [],
  shared: { total: 0, busy: 0 },
  verification: { total: 0, busy: 0 },
  queued: 0,
  running: 0,
  jobs: [],
  records,
  diagnostics: [],
});

/** A view over `nodes`, with the installation's object answering `records`. */
async function view(
  name: "view_person" | "view_repo",
  nodes: unknown[],
  records: Finished[],
) {
  const page = { hasNextPage: false, endCursor: "c" };
  const h = harness({
    "GET /app": ok({ slug: "nibfin" }),
    "POST /graphql": ok({
      data: name === "view_repo"
        ? {
            repository: {
              nameWithOwner: "ann/app",
              viewerPermission: "WRITE",
              issues: { totalCount: nodes.length, pageInfo: page, nodes },
            },
          }
        : { search: { issueCount: nodes.length, pageInfo: page, nodes } },
    }),
  }, {
    42: (request) => Promise.resolve(new URL(request.url).pathname.endsWith("/mine")
      ? json(200, { repos: [], hosts: [] })
      : json(200, statusOf(records))),
  });
  const { access } = await signedIn(h);
  const args = name === "view_repo" ? { repo: "ann/app" } : {};
  const answer = await rpc(h, access,
    call("tools/call", { name, arguments: args }));
  const { result } = await answer.json() as {
    result: {
      content: Array<{ text: string }>;
      structuredContent: { summary: { needs_you: number; repeated: unknown[] } };
    };
  };
  return {
    text: result.content[0].text,
    summary: result.structuredContent.summary,
  };
}

describe("the views", () => {
  const nodes = [node(1, "scope", "pending"), node(2, "scope", "shaped")];

  for (const name of ["view_person", "view_repo"] as const) {
    it(`list a repeated Issue in ${name}`, async () => {
      const { text, summary } = await view(name, nodes,
        [finished(1, 2000), finished(1, 3000), finished(2, 3000)]);
      assert.deepEqual(summary.repeated, [{
        repo: "ann/app",
        number: 1,
        url: "https://github.com/ann/app/issues/1",
        delivers: 2,
        lastDeliverEndedAt: "1970-01-01T00:00:03.000Z",
      }]);
      assert.equal(summary.needs_you, 1);
      assert.match(text,
        /^Deliver ended with success repeatedly .*: ann\/app#1 \(2 times\)\.$/m);
      assert.doesNotMatch(text, /T1/);
    });

    it(`say nothing of repetition in ${name} without any`, async () => {
      const { text, summary } = await view(name, nodes, [finished(2, 3000)]);
      assert.deepEqual(summary.repeated, []);
      assert.doesNotMatch(text, /repeatedly/);
    });
  }

  it("say in both descriptions what the count means", async () => {
    const h = harness();
    const { access } = await signedIn(h);
    const answer = await rpc(h, access, call("tools/list"));
    const { result } = await answer.json() as {
      result: { tools: Array<{ name: string; description: string }> };
    };
    for (const { name, description } of result.tools) {
      if (name !== "view_person" && name !== "view_repo") {
        assert.doesNotMatch(description, /summary\.repeated/);
        continue;
      }
      for (const said of [
        /`success` means only that the run ended normally/,
        /not that the Issue was delivered/,
        /`summary\.repeated` lists .* at least twice in the last 24 hours/,
        /an entry does not mean that the user has to act/,
        /the reason is in Nibfin's comments on the Issue/,
      ]) {
        assert.match(description, said);
      }
      if (name === "view_repo") {
        assert.ok(description.length <= 3000);
      }
    }
  });
});
