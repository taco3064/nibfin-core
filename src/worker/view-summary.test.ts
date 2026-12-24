// The counts and the next job of the view summaries, run through the MCP endpoint over
// a fake GitHub and installation object.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import "./fake-cloudflare.test.ts";
import { call, harness, rpc, signedIn } from "./fake-mcp.test.ts";
import type { Reply } from "./fake-worker.test.ts";
import type { Finished, LiveJob, Status } from "./views.ts";

const { json } = await import("./http.ts");

let logMock: ReturnType<typeof mock.method>;
beforeEach(() => {
  logMock = mock.method(console, "log", () => {});
});
afterEach(() => logMock.mock.restore());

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

const page = { hasNextPage: false, endCursor: "c" };

const repoPage = (nodes: unknown[]) => ok({
  data: {
    repository: {
      nameWithOwner: "ann/app",
      viewerPermission: "WRITE",
      issues: { totalCount: nodes.length, pageInfo: page, nodes },
    },
  },
});

const finished = (issue: number, endedAt: number, result: string): Finished => ({
  repo: "ann/app",
  issue,
  stage: "shape",
  host: "box",
  startedAt: 1000,
  endedAt,
  result,
});

const queued = (issue: number, waiting: string): LiveJob =>
  ({ repo: "ann/app", issue, stage: "deliver", state: "queued", waiting });

const emptyStatus: Status = {
  hosts: [],
  shared: { total: 0, busy: 0 },
  verification: { total: 0, busy: 0 },
  queued: 0,
  running: 0,
  jobs: [],
  records: [],
  diagnostics: [],
};

type Row = Record<string, unknown>;

interface Answer {
  content: Array<{ text: string }>;
  structuredContent: { issues: Row[]; summary: Row & { issues: Row[] } };
}

/** A view over `nodes`, with the installation's object answering `status`. */
async function view(
  name: "view_person" | "view_repo",
  nodes: unknown[],
  status: () => Response = () => json(200, emptyStatus),
) {
  const h = harness({
    "GET /app": ok({ slug: "nibfin" }),
    "POST /graphql": name === "view_repo"
      ? repoPage(nodes)
      : ok({ data: { search: { issueCount: nodes.length, pageInfo: page, nodes } } }),
  }, {
    42: (request) => Promise.resolve(new URL(request.url).pathname.endsWith("/mine")
      ? json(200, { repos: [], hosts: [] })
      : status()),
  });
  const { access } = await signedIn(h);
  const args = name === "view_repo" ? { repo: "ann/app" } : {};
  const answer = await rpc(h, access,
    call("tools/call", { name, arguments: args }));
  const { result } = await answer.json() as { result: Answer };
  return { text: result.content[0].text, data: result.structuredContent };
}

describe("the stage counts", () => {
  const nodes = [
    node(1, "request"),
    node(2),
    node(3, "scope"),
    node(4, "scope", "shaped"),
    node(5, "scope", "delivered"),
    node(6),
  ];

  for (const name of ["view_repo", "view_person"] as const) {
    it(`add up to the open Issues in ${name}`, async () => {
      const { text, data } = await view(name, nodes);
      assert.equal(data.summary.open, 6);
      assert.deepEqual(data.summary.stages,
        { scope: 1, shape: 1, deliver: 1, done: 1, none: 2 });
      assert.match(text,
        /6 open Issues: scope 1, shape 1, deliver 1, done 1, no stage 2\./);
    });
  }
});

describe("the next job", () => {
  const nodes = [1, 2, 3, 4, 5, 6].map((number) => node(number, "scope"));
  const status: Status = {
    ...emptyStatus,
    records: [
      finished(1, 3000, "success"),
      finished(2, 3000, "failed"),
      finished(3, 3000, "failed"),
      finished(4, 3000, "ISSUE_CLOSED"),
    ],
    jobs: [
      queued(1, "NEXT_EVENT"),
      queued(2, "BLOCKED"),
      // A running job of an offline station, with another queued behind it.
      {
        repo: "ann/app", issue: 3, stage: "deliver", state: "running", host: "box",
        online: false, waiting: "HOST_OFFLINE",
      },
      queued(3, "NEXT_EVENT"),
      // The first one in arrival order is the next to start.
      queued(6, "BLOCKED"),
      queued(6, "NEXT_EVENT"),
    ],
  };
  const states = (issues: Row[]) =>
    issues.map((issue) => [issue.latestRun, issue.nextJob]);

  it("is beside the last outcome in view_repo", async () => {
    const { data } = await view("view_repo", nodes, () => json(200, status));
    assert.deepEqual(states(data.summary.issues), [
      ["succeeded", "queued"],
      ["failed", "waiting"],
      ["running", "running"],
      ["stopped", null],
      ["none", null],
      ["none", "waiting"],
    ]);
    assert.ok(data.issues.every((issue) => !("nextJob" in issue)));
  });

  it("is null when the jobs were not read", async () => {
    const { data } = await view("view_repo", [node(1, "scope")],
      () => json(403, { code: "NOT_IN_INSTALLATION", message: "no" }));
    assert.deepEqual(states(data.summary.issues), [[null, null]]);
    assert.equal((data.issues[0].jobsError as Row).code, "NOT_IN_INSTALLATION");
  });

  it("is not in view_person", async () => {
    const { data } = await view("view_person", nodes, () => json(200, status));
    assert.ok(data.summary.issues.every((issue) => !("nextJob" in issue)));
  });
});

describe("requests in view_person", () => {
  const nodes = [
    node(1, "request", "pending"),
    node(2, "request", "pause"),
    node(3, "request"),
    node(4, "request", "scope", "shaped"),
  ];

  it("are listed once, staged and counted as other Issues are", async () => {
    const { data } = await view("view_person", nodes);
    assert.deepEqual(data.summary.issues.map((issue) => issue.number), [1, 2, 3, 4]);
    assert.equal(data.summary.open, 4);
    assert.deepEqual(data.summary.stages,
      { scope: 3, shape: 0, deliver: 1, done: 0, none: 0 });
    assert.equal(data.summary.needs_you, 2);
  });

  it("are named by the description", async () => {
    const h = harness();
    const { access } = await signedIn(h);
    const answer = await rpc(h, access, call("tools/list"));
    const { result } = await answer.json() as {
      result: { tools: Array<{ name: string; description: string }> };
    };
    const { description } = result.tools.find((item) => item.name === "view_person")!;
    assert.match(description, /open Issues that have `scope` or `request`/);
    assert.ok(description.length <= 3000);
  });
});

describe("the view descriptions", () => {
  it("say what the run fields mean", async () => {
    const h = harness();
    const { access } = await signedIn(h);
    const answer = await rpc(h, access, call("tools/list"));
    const { result } = await answer.json() as {
      result: { tools: Array<{ name: string; description: string }> };
    };
    const of = (name: string) =>
      result.tools.find((item) => item.name === name)!.description;
    for (const name of ["view_person", "view_repo"]) {
      assert.match(of(name), /Each Issue's `runs` is always null/);
    }
    for (const said of [
      /`summary\.stages` counts the open Issues listed by stage/,
      /`nextJob` in `summary\.issues` is `running`, `queued`/,
      /`latestRun` is `running` while a job runs/,
      /also while `nextJob` is `queued` or `waiting`/,
      /`health\.runs` is the outcome of the repository's last Nibfin job/,
    ]) {
      assert.match(of("view_repo"), said);
    }
    assert.doesNotMatch(of("view_person"), /nextJob|health\.runs/);
  });
});
