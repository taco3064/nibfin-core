// The counts, the next job and what each listed Issue holds in the views, run through
// the MCP endpoint over a fake GitHub and installation object.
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
  structuredContent: {
    /** Of `view_repo`; `view_person` groups its Issues by repository. */
    issues?: Row[];
    repos?: { issues: Row[] }[];
    edges?: Row[];
    summary: Row & { issues: Row[] };
  };
}

const listedIssues = (data: Answer["structuredContent"]) =>
  data.issues ?? data.repos!.flatMap((repo) => repo.issues);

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
    assert.ok(data.issues!.every((issue) => !("nextJob" in issue)));
  });

  it("is null when the jobs were not read", async () => {
    const { data } = await view("view_repo", [node(1, "scope")],
      () => json(403, { code: "NOT_IN_INSTALLATION", message: "no" }));
    assert.deepEqual(states(data.summary.issues), [[null, null]]);
    assert.equal((data.issues![0].jobsError as Row).code, "NOT_IN_INSTALLATION");
  });

  it("is the same in view_person", async () => {
    const repo = await view("view_repo", nodes, () => json(200, status));
    const person = await view("view_person", nodes, () => json(200, status));
    assert.deepEqual(states(person.data.summary.issues),
      states(repo.data.summary.issues));
  });

  for (const name of ["view_repo", "view_person"] as const) {
    it(`is counted in the text of ${name} when queued or waiting`, async () => {
      const { text } = await view(name, nodes, () => json(200, status));
      // Issues 1, 2 and 6; Issue 3 runs, although another job is queued behind.
      assert.match(text,
        /^Issues whose next job is queued \(ready to start or still waiting\): 3\.$/m);
    });

    it(`is not read in ${name} without the jobs`, async () => {
      const { text, data } = await view(name, [node(1, "scope")],
        () => json(403, { code: "NOT_IN_INSTALLATION", message: "no" }));
      assert.deepEqual(states(data.summary.issues), [[null, null]]);
      assert.match(text, /still waiting\): 0 \(not all read\)\.$/m);
      const [issue] = listedIssues(data);
      assert.ok(!("jobs" in issue));
      assert.equal((issue.jobsError as Row).code, "NOT_IN_INSTALLATION");
    });
  }
});

describe("the newest job beside successful route jobs", () => {
  const job = (issue: number, endedAt: number, stage: string, result: string) =>
    ({ ...finished(issue, endedAt, result), stage });
  const nodes = [1, 2, 3, 4].map((number) => node(number, "scope"));
  const status: Status = {
    ...emptyStatus,
    records: [
      job(1, 2000, "shape", "ISSUE_CLOSED"),
      job(1, 3000, "route", "success"),
      job(2, 2000, "shape", "failed"),
      job(2, 3000, "route", "success"),
      job(3, 2000, "shape", "success"),
      job(3, 3000, "route", "failed"),
      job(4, 2000, "route", "success"),
      job(4, 3000, "route", "success"),
    ],
  };

  for (const name of ["view_repo", "view_person"] as const) {
    it(`leaves them out of jobs and latestRun in ${name}`, async () => {
      const { data } = await view(name, nodes, () => json(200, status));
      assert.deepEqual(listedIssues(data).map((issue) =>
        (issue.jobs as Row[]).map((one) => [one.stage, one.result])), [
        [["shape", "ISSUE_CLOSED"]],
        [["shape", "failed"]],
        [["route", "failed"]],
        [],
      ]);
      assert.deepEqual(data.summary.issues.map((issue) => issue.latestRun),
        ["stopped", "failed", "failed", "none"]);
    });
  }

  it("is running while a job runs after only successful route jobs", async () => {
    const running: LiveJob =
      { repo: "ann/app", issue: 4, stage: "shape", state: "running", host: "box" };
    const { data } = await view("view_repo", [node(4, "scope")],
      () => json(200, { ...status, jobs: [running] }));
    assert.deepEqual(data.issues![0].jobs, []);
    assert.equal(data.summary.issues[0].latestRun, "running");
  });
});

describe("what a listed Issue holds", () => {
  const blocker = (number: number, state: string) => ({
    number, title: "b", state, url: "u",
    repository: { nameWithOwner: "ann/app" },
  });
  const nodes = [
    {
      ...node(1, "scope"),
      issueDependenciesSummary: { totalBlockedBy: 3 },
      blockedBy: {
        nodes: [blocker(7, "CLOSED"), blocker(8, "OPEN"), blocker(9, "CLOSED")],
      },
    },
    node(2, "scope"),
  ];
  const status: Status = {
    ...emptyStatus,
    records: [3000, 9000, 5000, 4000].map((endedAt) =>
      ({ ...finished(1, endedAt, "success"), stage: "deliver" })),
    jobs: [queued(1, "NEXT_EVENT")],
  };
  const read = (name: "view_person" | "view_repo") =>
    view(name, nodes, () => json(200, status));

  for (const name of ["view_repo", "view_person"] as const) {
    it(`is the newest finished job only in ${name}`, async () => {
      const { data } = await read(name);
      const [one, two] = listedIssues(data);
      assert.deepEqual((one.jobs as Row[]).map((job) => job.endedAt),
        ["1970-01-01T00:00:09.000Z"]);
      assert.deepEqual(two.jobs, []);
      // The count is still taken from every record.
      assert.deepEqual(
        (data.summary.repeated as Row[]).map((entry) => entry.delivers), [4]);
      assert.equal(data.summary.blocked, 1);
      assert.equal(data.summary.issues[0].openBlockers, 1);
    });
  }

  const numbers = (issue: Row) => (issue.blockedBy as Row[]).map((one) => one.number);

  it("is the open blockers only in view_person", async () => {
    const { data } = await read("view_person");
    assert.deepEqual(numbers(listedIssues(data)[0]), [8]);
  });

  it("keeps closed blockers in view_repo, in the edges too", async () => {
    const { data } = await read("view_repo");
    assert.deepEqual(numbers(data.issues![0]), [7, 8, 9]);
    assert.equal(data.edges!.length, 3);
  });

  it("makes the answer shorter than with every job and blocker", async () => {
    const { data } = await read("view_person");
    const [one] = listedIssues(data);
    const uncut = {
      ...one,
      jobs: status.records.map(() => (one.jobs as Row[])[0]),
      blockedBy: nodes[0].blockedBy.nodes,
    };
    assert.ok(JSON.stringify(one).length < JSON.stringify(uncut).length);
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
    assert.equal(data.summary.needs_you, 1);
    assert.equal(data.summary.paused, 1);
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
    for (const name of ["view_person", "view_repo"]) {
      for (const said of [
        /`nextJob` in `summary\.issues` is `running`, `queued`/,
        /`latestRun` is `running` while a job runs/,
        /also while `nextJob` is `queued` or `waiting`/,
        /does not mean that the Issue's work is finished/,
        /`none` means no running job and no such finished job in the last 24 hours/,
        /in the last 24 hours that you may see\./,
        /the last finished job, except successful `route` jobs/,
        /24 hours, except successful `route` jobs;/,
        /`summary\.needs_you` counts Issues with `pending`/,
        /`summary\.paused` other Issues with `pause`/,
        /`jobs` holds only its newest finished job of the last 24 hours/,
        /`view_hosts` with `repo`, and with `org` when another account owns/,
        /lists all of them, 50 a page/,
      ]) {
        assert.match(of(name), said);
      }
      assert.ok(of(name).length <= 3000, `${name}: ${of(name).length}`);
    }
    assert.match(of("view_repo"), /`summary\.stages` counts the open Issues/);
    assert.match(of("view_repo"),
      /`health\.runs` is the outcome of the repository's last Nibfin job/);
    assert.match(of("view_person"), /`blockedBy` lists only open blockers/);
    assert.match(of("view_repo"),
      /also hold closed blockers, told by their `state`; `view_person` lists only open/);
    for (const field of ["shared", "slots", "verification", "busy"]) {
      assert.match(of("view_hosts"), new RegExp(`\\b${field}\\b`));
    }
    for (const said of [
      /jobs and both `busy` counts are only those of the installation asked for/,
      /`shared\.total` can be lower, even 0, while the station works for another/,
      /a call with that account as `org` can show that work, if the user has access/,
    ]) {
      assert.match(of("view_hosts"), said);
    }
    assert.ok(of("view_hosts").length <= 3000);
    assert.doesNotMatch(of("view_person"), /health\.runs/);
  });
});
