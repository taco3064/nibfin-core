// The Issue states of `view_hosts` records and how the views tell `ISSUE_CLOSED` apart
// from a failure, run through the MCP endpoint over a fake GitHub and installation
// object.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import "./fake-cloudflare.test.ts";
import { call, harness, type Harness, rpc, signedIn } from "./fake-mcp.test.ts";
import { fakeDeps, type Reply } from "./fake-worker.test.ts";
import { outcomeOf } from "./job-outcome.ts";
import { hostsView, type Status } from "./views.ts";

const { json } = await import("./http.ts");
const { readConfig } = await import("./config.ts");

let logMock: ReturnType<typeof mock.method>;
beforeEach(() => {
  logMock = mock.method(console, "log", () => {});
});
afterEach(() => logMock.mock.restore());

type Row = Record<string, unknown>;
type Variables = Record<string, string | number>;

const installations: Reply = {
  status: 200,
  body: {
    installations: [{ id: 42, account: { login: "ann", type: "User" } }],
  },
};

const ran = (repo: string, issue: number | undefined, endedAt: number,
  result = "success") =>
  ({ repo, issue, stage: "shape", host: "box", startedAt: 1000, endedAt, result });

const statusWith = (records: Status["records"]): Status => ({
  hosts: [],
  shared: { total: 0, busy: 0 },
  verification: { total: 0, busy: 0 },
  queued: 0,
  running: 0,
  jobs: [],
  records,
  diagnostics: [],
});

const objectOf = (status: Status) => (request: Request) =>
  Promise.resolve(json(200, new URL(request.url).pathname.endsWith("/mine")
    ? { repos: [], hosts: [] }
    : status));

/** The variables of each Issue state call, and what GitHub answers it. */
type Graph = (variables: Variables) => Reply;

async function started(status: Status, graph: Graph) {
  const h = harness(
    { "GET /user/installations": installations }, { 42: objectOf(status) });
  const asked: Variables[] = [];
  const real = h.deps.fetch;
  h.deps.fetch = (input, init) => {
    if (!(input as string).endsWith("/graphql")) {
      return real(input, init);
    }
    const { variables } = JSON.parse(init!.body as string) as { variables: Variables };
    asked.push(variables);
    const reply = graph(variables) as { status: number; body?: unknown };
    return Promise.resolve(Response.json(reply.body ?? {}, { status: reply.status }));
  };
  const { access } = await signedIn(h);
  return { h, access, asked };
}

/** The numbers one call asks, in the order of its aliases. */
const numbersOf = (variables: Variables) => Object.keys(variables)
  .filter((key) => key.startsWith("number"))
  .map((_, i) => Number(variables[`number${i}`]));

/** Every asked Issue answered by `of`. */
const answering = (of: (number: number) => unknown, errors?: object[]): Graph =>
  (variables) => ({
    status: 200,
    body: {
      data: {
        repository: Object.fromEntries(
          numbersOf(variables).map((number, i) => [`i${i}`, of(number)])),
      },
      errors,
    },
  });

const open = answering(() => ({ state: "OPEN", stateReason: null }));

/** The answer of `view_hosts`; successful records show only when `asked` for them. */
async function hosts(h: Harness, access: string, asked: object = {}) {
  const answer = await rpc(h, access,
    call("tools/call", { name: "view_hosts", arguments: asked }));
  const { result } = await answer.json() as {
    result: {
      content: { text: string }[];
      structuredContent: { records: Row[]; recent: Row[] };
    };
  };
  const { records, recent } = result.structuredContent;
  return { text: result.content[0].text, records, recent };
}

const stateOf = ({ issueState, issueStateReason, issueStateError }: Row) => ({
  state: issueState,
  reason: issueStateReason,
  error: (issueStateError as { code: string } | undefined)?.code,
});

const codes = (records: Row[]) => records.map((record) => stateOf(record).error);

describe("a job result", () => {
  it("is stopped, not failed, when its Issue was closed", () => {
    assert.deepEqual(
      ["success", "ISSUE_CLOSED", "JOB_STOPPED", "JOB_FAILED"].map(outcomeOf),
      ["succeeded", "stopped", "failed", "failed"]);
  });
});

describe("the Issue states of view_hosts", () => {
  it("gives each record of an Issue job its current state", async () => {
    const states: Record<number, unknown> = {
      1: { state: "OPEN", stateReason: "REOPENED" },
      2: { state: "CLOSED", stateReason: "NOT_PLANNED" },
      3: { state: "CLOSED", stateReason: "COMPLETED" },
      4: { state: "CLOSED", stateReason: null },
      5: null,
      6: {},
    };
    const { h, access, asked } = await started(statusWith([
      ran("ann/app", 1, 9000),
      ran("Ann/App", 1, 8000, "ISSUE_CLOSED"),
      ran("ann/app", 2, 7000, "JOB_FAILED"),
      ran("ann/app", 3, 6000, "ISSUE_CLOSED"),
      ran("ann/app", 4, 5000),
      ran("ann/app", 5, 4000),
      ran("ann/app", 6, 3000),
      ran("ann/app", undefined, 2000),
    ]), answering((number) => states[number], [{ type: "NOT_FOUND" }]));
    const { text, records, recent } =
      await hosts(h, access, { repo: "ann/app" });
    assert.deepEqual(recent.map(stateOf), records.map(stateOf));
    const none = { reason: undefined, error: undefined };
    const closed = (reason: string | null) => ({ ...none, state: "closed", reason });
    const not = (error: string) => ({ state: undefined, reason: undefined, error });
    assert.deepEqual(records.map(stateOf), [
      { ...none, state: "open" },
      { ...none, state: "open" },
      closed("not_planned"),
      closed("completed"),
      closed(null),
      not("ISSUE_NOT_FOUND"),
      not("GITHUB_UNAVAILABLE"),
      { ...none, state: undefined },
    ]);
    assert.deepEqual(asked, [{
      owner: "ann", name: "app",
      number0: 1, number1: 2, number2: 3, number3: 4, number4: 5, number5: 6,
    }]);
    assert.equal(text.split("\n").slice(2).join("\n"), [
      "Finished in 24 h: 5 succeeded, 1 failed, 2 stopped (Issue closed).",
      "not read: Issue states (ISSUE_NOT_FOUND), Issue states (GITHUB_UNAVAILABLE)",
    ].join("\n"));
  });

  it("reads nothing without an Issue record", async () => {
    const { h, access, asked } =
      await started(statusWith([ran("ann/app", undefined, 2000)]), open);
    const { recent } = await hosts(h, access);
    assert.equal(recent.length, 1);
    assert.deepEqual(asked, []);
  });

  it("marks only the records of a repository that fails", async () => {
    const { h, access, asked } = await started(
      statusWith([ran("ann/bad", 1, 3000), ran("ann/app", 1, 2000)]),
      (variables) => variables.name === "bad" ? { status: 500 } : open(variables));
    const { records } = await hosts(h, access, { result: "success" });
    assert.deepEqual(codes(records), ["GITHUB_UNAVAILABLE", undefined]);
    assert.equal(records[1].issueState, "open");
    assert.equal(asked.filter(({ name }) => name === "bad").length, 4);
    assert.equal(asked.length, 5);
  });

  it("asks a repository once, and ten calls, the newest first", async () => {
    const many = Array.from(
      { length: 30 }, (_, i) => ran("ann/app", i + 1, 200_000 - i));
    const others = Array.from(
      { length: 10 }, (_, i) => ran(`ann/r${i}`, 1, 100_000 - i));
    const { h, access, asked } =
      await started(statusWith([...others, ...many]), open);
    const { records } = await hosts(h, access, { result: "success" });
    assert.equal(asked.length, 10);
    assert.equal(numbersOf(asked[0]).length, 30);
    // The oldest repository is past the ten calls.
    assert.deepEqual(
      records.filter((record) => record.issueStateError !== undefined)
        .map((record) => [record.repo, record.issue, stateOf(record).error]),
      [["ann/r9", 1, "SUBREQUESTS_LIMITED"]]);
  });

  it("reads only the Issues of the recent records and of the page", async () => {
    // 20 newer successes, then 60 failures of which a page holds 50.
    const newer = Array.from(
      { length: 20 }, (_, i) => ran("ann/app", i + 1, 200_000 - i));
    const failed = Array.from({ length: 60 },
      (_, i) => ran("ann/app", 101 + i, 100_000 - i, "JOB_FAILED"));
    const { h, access, asked } =
      await started(statusWith([...failed, ...newer]), open);
    const { records, recent } = await hosts(h, access);
    assert.deepEqual([recent.length, records.length], [20, 50]);
    assert.equal(asked.length, 1);
    assert.deepEqual(numbersOf(asked[0]), [
      ...Array.from({ length: 20 }, (_, i) => i + 1),
      ...Array.from({ length: 50 }, (_, i) => 101 + i),
    ]);
    assert.ok([...records, ...recent].every((record) => record.issueState === "open"));
  });

  it("marks an Issue no subrequest is left for", async () => {
    const h = harness({}, { 42: objectOf(statusWith([ran("ann/app", 1, 2000)])) });
    const deps = fakeDeps({
      "GET /user": { status: 200, body: { id: 100, login: "ann" } },
      "GET /user/installations": installations,
    });
    const view = await hostsView({
      deps,
      env: h.env,
      app: readConfig(h.env),
      origin: "https://w.example",
      count: { used: 41 },
      userId: 7,
    }, "ghu_x", undefined);
    assert.ok("recent" in view);
    assert.equal(view.recent[0].issueStateError?.code, "SUBREQUESTS_LIMITED");
    assert.ok(!deps.calls.some((made) => made.url === "/graphql"));
  });

  it("signs the user out when the token stays refused", async () => {
    const { h, access } = await started(
      statusWith([ran("ann/app", 1, 2000)]), () => ({ status: 401 }));
    const reply = await rpc(h, access,
      call("tools/call", { name: "view_hosts", arguments: {} }));
    assert.equal(reply.status, 401);
    assert.equal(h.grantsOf(), 0);
  });
});

describe("a newest job that stopped at a closed Issue", () => {
  const page = (nodes: unknown[]) => ({
    status: 200,
    body: {
      data: {
        repository: {
          nameWithOwner: "ann/app",
          viewerPermission: "WRITE",
          issues: {
            totalCount: nodes.length,
            pageInfo: { hasNextPage: false, endCursor: "c" },
            nodes,
          },
        },
      },
    },
  });

  it("is stopped in view_repo, keeping its result", async () => {
    const node = {
      number: 1, title: "T", url: "u", createdAt: "2026-12-01T00:00:00Z",
      repository: { nameWithOwner: "ann/app", viewerPermission: "WRITE" },
      labels: { nodes: [{ name: "scope" }] },
    };
    const { h, access } = await started(statusWith([
      ran("ann/app", 1, 3000, "ISSUE_CLOSED"),
      ran("ann/app", 1, 2000, "JOB_FAILED"),
    ]), () => page([node]));
    const answer = await rpc(h, access,
      call("tools/call", { name: "view_repo", arguments: { repo: "ann/app" } }));
    const { result } = await answer.json() as {
      result: {
        content: { text: string }[];
        structuredContent: {
          lastJob: Row;
          health: Row;
          issues: { jobs: Row[] }[];
          summary: { issues: Row[] };
        };
      };
    };
    const data = result.structuredContent;
    assert.equal(data.health.runs, "stopped");
    assert.equal(data.lastJob.result, "ISSUE_CLOSED");
    assert.equal(data.issues[0].jobs[0].result, "ISSUE_CLOSED");
    assert.equal(data.summary.issues[0].latestRun, "stopped");
    assert.match(result.content[0].text,
      /0 succeeded, 0 failed, 1 stopped \(Issue closed\)\./);
    assert.match(result.content[0].text, /Newest Nibfin run: stopped\./);
  });
});
