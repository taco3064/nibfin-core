// The view tools, run through the MCP endpoint over a fake GitHub and installation
// objects. What they answer is checked against gh-nibfin's `status.schema.json`, a copy
// of its commit 04a6c7f in `testdata`.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import "./fake-cloudflare.test.ts";
import {
  addJob,
  checkIn,
  connect,
  done,
  jobIds,
  registerRepo,
  settingRoutes,
} from "./drive-worker.test.ts";
import { FakeGitHub, meId } from "./fake-exclusion.test.ts";
import {
  call,
  harness,
  type Harness,
  quotaText,
  rpc,
  signedIn,
} from "./fake-mcp.test.ts";
import {
  appConfig,
  fakeDeps,
  fakeWorker,
  type Reply,
} from "./fake-worker.test.ts";
import { causeDigest, readExclusion } from "./exclusion.ts";
import { hostsView, personView, repoView, type Status } from "./views.ts";

const { route } = await import("./routes.ts");
const { failure, json } = await import("./http.ts");
const { readConfig } = await import("./config.ts");

let logMock: ReturnType<typeof mock.method>;
beforeEach(() => {
  logMock = mock.method(console, "log", () => {});
});
afterEach(() => logMock.mock.restore());

interface Schema {
  $ref?: string;
  $defs?: Record<string, Schema>;
  type?: string | string[];
  items?: Schema;
  properties?: Record<string, Schema>;
  required?: string[];
  additionalProperties?: boolean | Schema;
}

const schema = JSON.parse(readFileSync(
  new URL("testdata/status.schema.json", import.meta.url), "utf8")) as Schema;

/** The kinds of JSON value `value` is, as the schema names them. */
function kinds(value: unknown): string[] {
  if (value === null) {
    return ["null"];
  }
  if (Array.isArray(value)) {
    return ["array"];
  }
  return Number.isInteger(value) ? ["integer", "number"] : [typeof value];
}

function check(value: unknown, rule: Schema, at: string): void {
  if (rule.$ref !== undefined) {
    return check(value, schema.$defs![rule.$ref.slice("#/$defs/".length)], at);
  }
  const types = [rule.type ?? []].flat();
  assert.ok(
    types.length === 0 || kinds(value).some((kind) => types.includes(kind)),
    `${at}: ${JSON.stringify(value)} is not ${types.join("|")}`);
  if (Array.isArray(value)) {
    value.forEach((item, i) => check(item, rule.items!, `${at}[${i}]`));
    return;
  }
  if (typeof value !== "object" || value === null) {
    return;
  }
  for (const name of rule.required ?? []) {
    assert.ok(name in value, `${at}: no ${name}`);
  }
  for (const [name, item] of Object.entries(value)) {
    const known = rule.properties?.[name] ?? rule.additionalProperties;
    assert.ok(typeof known === "object", `${at}: unknown ${name}`);
    check(item, known, `${at}.${name}`);
  }
}

const valid = (value: unknown, name: string) =>
  check(value, { $ref: `#/$defs/${name}` }, name);

/** `value` without the named fields, which the views add to the schema's objects. */
function without(value: object, ...names: string[]): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(value).filter(([name]) => !names.includes(name)));
}

/**
 * `view_hosts` data against the schema, without what it adds to it; `recent` holds
 * records as `records` does.
 */
function validReport(data: Record<string, unknown>): void {
  const plain = (records: unknown) => (records as object[]).map((record) => without(
    record, "issueUrl", "issueState", "issueStateReason", "issueStateError"));
  const report = without(
    data, "summary", "recent", "recordsTotal", "next", "waitingNote");
  valid({ ...report, records: plain(data.records) }, "status.WorkerReport");
  plain(data.recent).forEach((record) => valid(record, "status.WorkerRecord"));
}

const ok = (body: unknown): Reply => ({ status: 200, body });
const graphql = "POST /graphql";
const personal = { login: "ann", type: "User" };

const installationsOf = (...accounts: [number, string][]): Reply => ok({
  installations: accounts.map(([id, login]) => ({
    id,
    account: login === "ann" ? personal : { login, type: "Organization" },
  })),
});

interface Extra {
  labels?: string[];
  blockedBy?: { repo?: string; number: number; state: string }[];
  totalBlockedBy?: number;
  permission?: string | null;
}

/** An Issue as the views' GraphQL query answers it. */
const node = (
  repo: string,
  number: number,
  { labels = ["scope"], blockedBy = [], totalBlockedBy, permission = "ADMIN" }:
    Extra = {},
) => ({
  number,
  title: `T${number}`,
  url: `https://github.com/${repo}/issues/${number}`,
  createdAt: "2026-12-01T00:00:00Z",
  repository: { nameWithOwner: repo, viewerPermission: permission },
  labels: { nodes: labels.map((name) => ({ name })) },
  issueDependenciesSummary: { totalBlockedBy: totalBlockedBy ?? blockedBy.length },
  blockedBy: {
    nodes: blockedBy.map((blocker) => ({
      number: blocker.number,
      title: "b",
      state: blocker.state,
      url: "u",
      repository: { nameWithOwner: blocker.repo ?? repo },
    })),
  },
});

const found = (nodes: unknown[], next = false) => ok({
  data: {
    search: {
      issueCount: nodes.length,
      pageInfo: { hasNextPage: next, endCursor: "c" },
      nodes,
    },
  },
});

const repoPage = (nodes: unknown[], next = false, extra: object = {}) => ok({
  data: {
    repository: {
      nameWithOwner: "ann/app",
      viewerPermission: "WRITE",
      issues: {
        totalCount: nodes.length,
        pageInfo: { hasNextPage: next, endCursor: "c" },
        nodes,
      },
      ...extra,
    },
  },
});

interface Said {
  id?: number;
  body: string;
  login?: string;
  kind?: string;
  at?: string;
}

const comment = (
  { id = 1, body, login = "nibfin", kind = "Bot", at = "2026-12-02T00:00:00Z" }: Said,
) => ({
  fullDatabaseId: String(id),
  url: `https://github.com/c/${id}`,
  body,
  createdAt: at,
  updatedAt: at,
  author: { __typename: kind, login },
});

const history = (
  comments: unknown[],
  { events = [] as unknown[], more = false, earlier = false } = {},
) => ({
  issue: {
    comments: { pageInfo: { hasNextPage: more }, nodes: comments },
    timelineItems: { pageInfo: { hasPreviousPage: earlier }, nodes: events },
  },
});

const histories = (...list: unknown[]) =>
  ok({ data: Object.fromEntries(list.map((item, i) => [`i${i}`, item])) });

const pendingBody = "<!-- nibfin:pending -->\nNibfin stopped.";

async function record(status: string, action: string, details = "") {
  return "<!-- nibfin:repair -->\n" +
    `<!-- nibfin:repair-state for=${await causeDigest(pendingBody)} ` +
    `status=${status} action=${action} handled= -->\n` +
    "- Category: E\n- Reason: Two merges conflict.\n- Done: Nothing.\n" +
    `- Advice: Choose.\n${details}`;
}

const options = "\n### Options\n\n1. **Keep** (recommended)\n   Stays.\n" +
  "   Issue change: None.\n2. **Drop**\n   Goes.\n   Issue change: Gone.\n";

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

const station = (name: string, login: string, total: number, busy: number) => ({
  name,
  login,
  online: true,
  slots: { claude: total },
  verification: 0,
  shared: { total, busy },
  busy,
});

const finished = (repo: string, issue: number, endedAt: number, result: string) =>
  ({ repo, issue, stage: "shape", host: "box", startedAt: 1000, endedAt, result });

/** An installation's object: `repos` answers `/mine`, `other` any other request. */
const objectOf = (other: () => Promise<Response>, repos: string[] = []) =>
  (request: Request) => new URL(request.url).pathname.endsWith("/mine")
    ? Promise.resolve(json(200, { repos, hosts: [] }))
    : other();

const object = (status: Status) =>
  objectOf(() => Promise.resolve(json(200, status)));

interface Result {
  content: Array<{ text: string }>;
  structuredContent: Record<string, unknown>;
  isError?: boolean;
}

async function started(
  routes: Record<string, Reply | Reply[]> = {},
  objects: Parameters<typeof harness>[1] = {},
) {
  const h = harness({
    "GET /user/installations": installationsOf([42, "ann"]),
    "GET /app": ok({ slug: "nibfin" }),
    ...routes,
  }, { 42: object(emptyStatus), ...objects });
  const { access } = await signedIn(h);
  return { h, access };
}

async function tool(h: Harness, access: string, name: string, args: object = {}) {
  const answer = await rpc(h, access,
    call("tools/call", { name, arguments: args }));
  const message = await answer.json() as { result: Result; error?: object };
  return { status: answer.status, ...message };
}

/** A view's data and summary text; the JSON text block holds the same data. */
async function view(h: Harness, access: string, name: string, args: object = {}) {
  const { result } = await tool(h, access, name, args);
  assert.ok(!result.isError, result.content[0].text);
  const [{ text }, data] = result.content;
  assert.deepEqual(JSON.parse(data.text), result.structuredContent);
  return { text, data: result.structuredContent };
}

type Row = Record<string, unknown>;

interface PersonData {
  user: string;
  repos: { repo: string; permission: string; issues: Row[] }[];
  liveJobs: Row[];
  truncated: boolean;
  issuesError?: Row;
  summary: Row & { issues: Row[] };
}

function validPerson(data: unknown): PersonData {
  const person = data as PersonData;
  person.repos.forEach((repo) => valid(
    { ...repo, issues: repo.issues.map((issue) => without(issue, "stage")) },
    "status.RepoIssues"));
  person.liveJobs.forEach((job) => valid(job, "status.WorkerJob"));
  return person;
}

interface RepoData {
  repo: string;
  permission: string | null;
  issues: Row[];
  liveJobs: Row[];
  truncated: boolean;
  issuesError?: Row;
  lastJob?: Row;
  lastJobError?: Row;
  edges: Row[];
  health: { runs: string | null; worker: Row & { queue?: Row; error?: Row } };
  summary: Row & { issues: Row[] };
}

function validRepo(data: unknown): RepoData {
  const repo = data as RepoData;
  repo.issues.forEach((issue) => valid(without(issue, "stage"), "status.Issue"));
  repo.liveJobs.forEach((job) => valid(job, "status.WorkerJob"));
  if (repo.lastJob !== undefined) {
    valid(repo.lastJob, "status.WorkerRecord");
  }
  if (repo.health.worker.queue !== undefined) {
    valid(repo.health.worker.queue, "status.WorkerQueue");
  }
  return repo;
}

const queuedLine = "Issues whose next job is queued (ready to start or still waiting):";
const code = (value: unknown) => (value as { code: string } | undefined)?.code;

const errorsOf = (issues: Row[], field: string) =>
  issues.map((issue) => code(issue[field]));

describe("view_person", () => {
  it("names the tools that act on an Issue, as listed", async () => {
    const { h, access } = await started();
    const answer = await rpc(h, access, call("tools/list"));
    const { result } = await answer.json() as {
      result: { tools: Array<{ name: string; description: string }> };
    };
    const names = result.tools.map((item) => item.name);
    for (const name of ["view_person", "view_repo"]) {
      const { description } = result.tools.find((item) => item.name === name)!;
      for (const named of ["answer", "exclusion", "pause", "resume"]) {
        assert.ok(description.includes(`\`${named}\``), `${name}: ${named}`);
        assert.ok(names.includes(named), named);
      }
      assert.ok(!description.includes("happen elsewhere"));
    }
  });

  it("shows stages, pending states, jobs and the counts", async () => {
    const choose = await record("waiting-for-choice", "options", options);
    const repairing = await record("repairing", "agent");
    const status: Status = {
      ...emptyStatus,
      hosts: [station("box", "Ann", 3, 1), station("other", "bo", 5, 5)],
      jobs: [
        { repo: "ann/app", issue: 2, stage: "deliver", state: "running", host: "box" },
        { repo: "ann/app", issue: 3, stage: "shape", state: "queued", waiting: "X" },
        { repo: "ann/app", issue: 99, stage: "shape", state: "running" },
      ],
      records: [
        finished("Ann/App", 1, 2000, "failed"),
        finished("ann/app", 1, 3000, "success"),
        finished("ann/app", 3, 2000, "failed"),
      ],
    };
    const { h, access } = await started({
      [graphql]: [
        found([
          node("zed/lib", 5),
          node("ann/app", 3, { labels: ["scope", "Pending"] }),
          node("ann/app", 2, { labels: ["scope", "shaped", "pause"] }),
          node("ann/app", 1, {
            labels: ["scope", "delivered", "pending"],
            blockedBy: [{ number: 9, state: "OPEN" }],
            totalBlockedBy: 30,
          }),
          {},
        ]),
        histories(
          history([
            comment({ id: 1, body: pendingBody }),
            comment({ id: 2, body: repairing }),
          ]),
          history([
            comment({ id: 3, body: pendingBody, login: "nibfin[bot]" }),
            comment({ id: 4, body: choose, login: "nibfin[bot]" }),
          ]),
        ),
      ],
    }, { 42: object(status) });
    const { text, data } = await view(h, access, "view_person");
    const person = validPerson(data);
    assert.equal(person.user, "ann");
    assert.deepEqual(person.repos.map((repo) => repo.repo), ["ann/app", "zed/lib"]);
    const [one, two, three] = person.repos[0].issues;
    assert.deepEqual(one.repair, {
      state: "repairing",
      reason: "Two merges conflict.",
      category: "E",
      done: "Nothing.",
      advice: "Choose.",
      record: "https://github.com/c/2",
    });
    assert.equal((three.repair as Row).state, "choose");
    assert.equal((three.repair as { options: Row[] }).options[0].issueChange, "None.");
    assert.equal(two.repair, undefined);
    assert.deepEqual((one.jobs as Row[]).map((job) => job.result), ["success"]);
    assert.deepEqual(two.jobs, []);
    assert.deepEqual(person.liveJobs.map((job) => job.issue), [2, 3]);
    assert.equal(code(person.repos[1].issues[0].jobsError), "NOT_INSTALLED");
    const issues = person.repos.flatMap((repo) => repo.issues);
    assert.deepEqual(issues.map((issue) => [issue.stage, issue.runs]),
      [["done", null], ["deliver", null], ["shape", null], ["shape", null]]);
    assert.ok(issues.every((issue) => !("runsError" in issue)));
    assert.deepEqual(person.summary, {
      open: 4,
      stages: { scope: 0, shape: 2, deliver: 1, done: 1, none: 0 },
      needs_you: 1, paused: 1,
      repairing: 1,
      blocked: 1,
      repeated: [],
      runs: { running: 1, succeeded: 1, failed: 1, stopped: 0, complete: false },
      stations: { count: 1, total: 3, busy: 1 },
      issues: [
        {
          repo: "ann/app", number: 1, stage: "done", state: "repairing",
          latestRun: "succeeded",
          nextJob: null, blockedByComplete: false, openBlockers: 1,
        },
        {
          repo: "ann/app", number: 2, stage: "deliver", state: null,
          latestRun: "running", nextJob: "running", openBlockers: 0,
        },
        {
          repo: "ann/app", number: 3, stage: "shape", state: "choose",
          latestRun: "failed", nextJob: "waiting", openBlockers: 0,
        },
        {
          repo: "zed/lib", number: 5, stage: "shape", state: null, latestRun: null,
          nextJob: null, openBlockers: 0,
        },
      ],
    });
    assert.equal(text, [
      "4 open Issues: scope 0, shape 2, deliver 1, done 1, no stage 0.",
      "Needs you: 1; paused: 1; repairing: 1; blocked by an open Issue: 1.",
      "Latest Nibfin runs: 1 running, 1 succeeded, 1 failed, 0 stopped " +
        "(Issue closed) (not all read).",
      `${queuedLine} 1 (not all read).`,
      "Your stations: 1 online, 1 of 3 job slots busy.",
      "Manual Issues, which only you can do: 0 can be done now, 0 waiting.",
      "not read: jobs (NOT_INSTALLED)",
    ].join("\n"));
    const [search, asked] = h.deps.calls.filter((made) => made.url === "/graphql")
      .map((made) => made.body as { variables: Row });
    assert.equal(search.variables.search,
      "is:issue is:open label:scope,request assignee:ann");
    assert.deepEqual(
      [asked.variables.number0, asked.variables.number1], [1, 3]);
  });

  it("answers nothing without Issues, asking no status", async () => {
    const { h, access } =
      await started({ [graphql]: found([]) }, { 42: object(emptyStatus) });
    const { text, data } = await view(h, access, "view_person");
    assert.deepEqual(validPerson(data).repos, []);
    assert.equal((data.summary as Row).stations, null);
    assert.doesNotMatch(text, /stations|not read/);
    assert.deepEqual(data.nibfinRepos, []);
    assert.equal(
      h.deps.calls.filter((made) => made.url === "/user/installations").length, 1);
  });

  it("cuts the list after two pages, or at a page that fails", async () => {
    const two = await started({
      [graphql]: [found([node("x/y", 1)], true), found([node("x/y", 2)], true)],
    });
    const cut = await view(two.h, two.access, "view_person");
    assert.equal(validPerson(cut.data).truncated, true);
    assert.equal(validPerson(cut.data).summary.open, 2);
    assert.match(cut.text, /^2 open Issues listed \(more exist\)/);
    const failing = await started({
      [graphql]: [found([node("x/y", 1)], true), { status: 500 }],
    });
    const part = await view(failing.h, failing.access, "view_person");
    assert.equal(code(validPerson(part.data).issuesError), "GITHUB_UNAVAILABLE");
    assert.equal(validPerson(part.data).truncated, true);
    assert.match(part.text, /not read: Issues \(GITHUB_UNAVAILABLE\)/);
  });

  it("is an error when the first read fails", async () => {
    const { h, access } = await started({ [graphql]: { status: 500 } });
    const { result } = await tool(h, access, "view_person");
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /^GITHUB_UNAVAILABLE/);
  });

  it("asks three installations, those with the most Issues", async () => {
    const owners = ["a", "b", "c", "d"];
    const accounts = owners.map((owner, i): [number, string] => [i + 1, owner]);
    const nodes = owners.flatMap((owner, i) =>
      Array.from({ length: 4 - i }, (_, n) => node(`${owner}/r`, n + 1)));
    const asked: number[] = [];
    const objects = Object.fromEntries(accounts.map(([id]) => [id, objectOf(() => {
      asked.push(id);
      return id === 2
        ? Promise.resolve(failure(new Error("storage failed")))
        : Promise.resolve(json(200, emptyStatus));
    })]));
    const { h, access } = await started({
      "GET /user/installations": installationsOf(...accounts),
      [graphql]: found(nodes),
    }, objects);
    const { data } = await view(h, access, "view_person");
    assert.deepEqual(asked, [1, 2, 3]);
    assert.deepEqual(
      validPerson(data).repos.map((repo) => code(repo.issues[0].jobsError)),
      [undefined, "WORKER_FAILED", undefined, "SUBREQUESTS_LIMITED"]);
  });

  it("takes installations with as many Issues in their order", async () => {
    const asked: number[] = [];
    const answers = (id: number) => objectOf(() => {
      asked.push(id);
      return Promise.resolve(json(200, emptyStatus));
    });
    const { h, access } = await started({
      "GET /user/installations": installationsOf([2, "a"], [1, "b"]),
      [graphql]: found(
        [node("a/r", 1, { permission: null }), node("b/r", 1)]),
    }, { 1: answers(1), 2: answers(2) });
    const { data } = await view(h, access, "view_person");
    assert.deepEqual(asked, [1, 2]);
    assert.equal(validPerson(data).repos[0].permission, null);
  });

  it("says when the installations are not listed", async () => {
    const { h, access } = await started({
      "GET /user/installations": { status: 500 },
      [graphql]: found([node("x/y", 1)]),
    });
    const { data } = await view(h, access, "view_person");
    assert.equal(
      code(validPerson(data).repos[0].issues[0].jobsError), "GITHUB_UNAVAILABLE");
  });

  it("reads again with a refreshed token", async () => {
    let asks = 0;
    const { h, access } = await started({ [graphql]: found([node("ann/app", 1)]) }, {
      42: objectOf(() => Promise.resolve(++asks === 1
        ? json(401, { code: "USER_TOKEN_INVALID", message: "no" })
        : json(200, emptyStatus))),
    });
    const { data } = await view(h, access, "view_person");
    assert.deepEqual(validPerson(data).repos[0].issues[0].jobs, []);
    assert.equal(asks, 2);
  });

  it("tells a used up quota as every tool does", async () => {
    const { h, access } = await started({ [graphql]: found([node("ann/app", 1)]) }, {
      42: () => Promise.resolve(failure(new Error(quotaText))),
    });
    const { error } = await tool(h, access, "view_person");
    assert.match(JSON.stringify(error), /CLOUDFLARE_QUOTA_EXCEEDED/);
  });
});

describe("pending states", () => {
  const pendingNodes = (count: number) => Array.from({ length: count }, (_, i) =>
    node("x/y", i + 1, { labels: ["scope", "pending"] }));

  async function states(routes: Record<string, Reply | Reply[]>) {
    const { h, access } = await started(routes);
    const { data } = await view(h, access, "view_person");
    return { h, issues: validPerson(data).repos[0].issues };
  }

  it("reads twenty, ten a call", async () => {
    const batch = histories(...Array.from({ length: 10 }, () => history([])));
    const { h, issues } = await states(
      { [graphql]: [found(pendingNodes(21)), batch] });
    assert.deepEqual(
      issues.map((issue) => code(issue.pendingCommentError)),
      [...Array.from({ length: 20 }, () => undefined), "SUBREQUESTS_LIMITED"]);
    assert.equal(h.deps.calls.filter((made) => made.url === "/graphql").length, 3);
    assert.equal(h.deps.calls.filter((made) => made.url === "/app").length, 1);
  });

  it("leaves a state unread rather than guess it", async () => {
    const marked = [
      comment({ body: pendingBody }),
      comment({ body: "<!-- nibfin:scope-request -->", at: "2026-11-01T00:00:00Z" }),
      comment({ body: await record("repairing", "agent") }),
    ];
    const unlabeled = {
      createdAt: "2026-11-02T00:00:00Z", label: { name: "Pending" },
    };
    const { issues } = await states({
      [graphql]: [found(pendingNodes(7)), histories(
        history([comment({ body: pendingBody })], { more: true }),
        history(marked, { more: true }),
        history(marked, { earlier: true }),
        history(marked, { earlier: true, events: [unlabeled, unlabeled] }),
        // A person's comment with Nibfin's marker is not Nibfin's.
        history([comment({ body: pendingBody, kind: "User" })]),
        { issue: null },
        null,
      )],
    });
    assert.deepEqual(errorsOf(issues, "pendingCommentError"), [
      "ISSUE_HISTORY_TOO_LONG", undefined, "ISSUE_HISTORY_TOO_LONG", undefined,
      undefined, "ISSUE_NOT_FOUND", "ISSUE_NOT_FOUND",
    ]);
    assert.deepEqual(
      issues.map((issue) => (issue.repair as Row | undefined)?.state),
      [undefined, "repairing", undefined, "repairing", "act", undefined, undefined]);
  });

  it("names an Issue GitHub did not find", async () => {
    const { issues } = await states({
      [graphql]: [found(pendingNodes(1)), ok({
        data: { i0: null }, errors: [{ type: "NOT_FOUND" }],
      })],
    });
    assert.match(JSON.stringify(issues[0].pendingCommentError), /cannot see it/);
  });

  it("says why when the history or the App cannot be read", async () => {
    const graph = await states(
      { [graphql]: [found(pendingNodes(1)), { status: 500 }] });
    assert.deepEqual(
      errorsOf(graph.issues, "pendingCommentError"), ["GITHUB_UNAVAILABLE"]);
    const slug = await states(
      { [graphql]: found(pendingNodes(1)), "GET /app": { status: 500 } });
    assert.deepEqual(
      errorsOf(slug.issues, "pendingCommentError"), ["GITHUB_UNAVAILABLE"]);
  });

  it("signs the user out when the token stays refused", async () => {
    const { h, access } = await started(
      { [graphql]: [found(pendingNodes(1)), { status: 401 }] });
    const reply = await rpc(h, access,
      call("tools/call", { name: "view_person", arguments: {} }));
    assert.equal(reply.status, 401);
    assert.equal(h.grantsOf(), 0);
  });

  it("are those `exclusion` reads", async () => {
    const fixtures = ["choose.md", "steps.md", "wait.md", "choice-applied.md"];
    for (const name of fixtures) {
      const github = new FakeGitHub();
      github.event("labeled", "pending", "2026-11-28T00:00:00Z");
      const text = readFileSync(
        new URL(`testdata/exclusion/${name}`, import.meta.url), "utf8")
        .replace(/for=[0-9a-f]{16}/, `for=${await causeDigest(pendingBody)}`);
      github.core(pendingBody);
      github.core(text.startsWith("<!-- nibfin:repair -->")
        ? text
        : `<!-- nibfin:repair -->\n${text}`);
      github.add(meId, "me", "1");
      const read = await readExclusion(
        github, appConfig, "ghu_me", { repo: "o/r", issue: 7 });
      for (const login of ["nibfin", "nibfin[bot]"]) {
        const comments = github.comments.map((item) => {
          const { id, body, created_at: at, user } = item as {
            id: number; body: string; created_at: string; user: { login: string };
          };
          const own = user.login === "nibfin[bot]";
          return comment({
            id, body, at, login: own ? login : "me", kind: own ? "Bot" : "User",
          });
        });
        const { issues } = await states(
          { [graphql]: [found(pendingNodes(1)), histories(history(comments))] });
        const repair = issues[0].repair as Row & { options?: Row[]; steps?: Row[] };
        const named = { repairing: "repairing", "waiting-for-choice": "choose",
          "needs-person": "act" }[read.state!];
        assert.equal(repair.state, named, name);
        assert.equal(repair.reason, read.reason);
        assert.equal(repair.options?.length ?? 0, read.options.length);
        assert.deepEqual(repair.steps ?? [], read.steps);
        assert.deepEqual(repair.bugReport ?? null, read.bug_report);
      }
    }
  });
});

describe("view_repo", () => {
  const status: Status = {
    ...emptyStatus,
    hosts: [station("box", "ann", 2, 1), { ...station("off", "ann", 0, 0),
      online: false }],
    jobs: [
      { repo: "ann/app", issue: 2, stage: "deliver", state: "running", host: "box" },
      { repo: "ann/app", sha: "abc", stage: "route", state: "queued", waiting: "X" },
      { repo: "ann/other", issue: 2, stage: "deliver", state: "running" },
    ],
    records: [
      finished("ann/app", 1, 3000, "success"),
      finished("ann/app", 2, 4000, "failed"),
      finished("ann/other", 1, 9000, "success"),
    ],
  };

  it("shows the Issues, their edges and the health", async () => {
    const { h, access } = await started({
      [graphql]: repoPage([
        node("ann/app", 2, {
          labels: ["request"],
          blockedBy: [
            { number: 1, state: "OPEN" },
            { repo: "ann/lib", number: 7, state: "CLOSED" },
          ],
          totalBlockedBy: 25,
        }),
        node("ann/app", 1, { labels: [] }),
      ]),
    }, { 42: object(status) });
    const { text, data } = await view(h, access, "view_repo", { repo: "Ann/App" });
    const repo = validRepo(data);
    assert.equal(repo.repo, "ann/app");
    assert.equal(repo.permission, "WRITE");
    assert.deepEqual(repo.issues.map((issue) => issue.number), [1, 2]);
    assert.deepEqual(repo.issues.map((issue) => issue.stage), [null, "scope"]);
    assert.ok(repo.issues.every((issue) => !("runsError" in issue)));
    assert.deepEqual(repo.edges, [
      { dependent: 2, blocker: { repo: "ann/app", number: 1, state: "OPEN" } },
      { dependent: 2, blocker: { repo: "ann/lib", number: 7, state: "CLOSED" } },
    ]);
    assert.equal(repo.liveJobs.length, 2);
    assert.equal(repo.lastJob?.result, "failed");
    assert.equal(repo.health.runs, "failed");
    assert.deepEqual(repo.health.worker, {
      answered: true,
      queue: {
        queued: 1, running: 1, hostsOnline: 1, hostsTotal: 2,
        verification: { total: 0, busy: 0 }, shared: { total: 0, busy: 0 },
      },
    });
    assert.deepEqual(repo.summary.issues, [
      {
        number: 1, stage: null, state: null, latestRun: "succeeded", nextJob: null,
        openBlockers: 0,
      },
      {
        number: 2, stage: "scope", state: null, latestRun: "running",
        nextJob: "running", blockedByComplete: false, openBlockers: 1,
      },
    ]);
    assert.doesNotMatch(JSON.stringify(data), /image|memory/i);
    assert.equal(text, [
      "ann/app.",
      "2 open Issues: scope 1, shape 0, deliver 0, done 0, no stage 1.",
      "Needs you: 0; paused: 0; repairing: 0; blocked by an open Issue: 1.",
      "Latest Nibfin runs: 1 running, 1 succeeded, 0 failed, " +
        "0 stopped (Issue closed).",
      `${queuedLine} 0.`,
      "Worker: answered, 1 of 2 stations online, 1 queued, 1 running.",
      "Newest Nibfin run: failed.",
    ].join("\n"));
  });

  it("names the repository as asked when GitHub does not name it", async () => {
    const { h, access } = await started(
      { [graphql]: repoPage([], false, { nameWithOwner: undefined }) },
      { 42: object(emptyStatus) });
    const { data } = await view(h, access, "view_repo", { repo: "ann/app" });
    assert.equal(validRepo(data).repo, "ann/app");
  });

  it("tells a repository without a recent run, and a successful one", async () => {
    const none = await started(
      { [graphql]: repoPage([], false, { viewerPermission: null }) },
      { 42: object(emptyStatus) });
    const empty = validRepo(
      (await view(none.h, none.access, "view_repo", { repo: "ann/app" })).data);
    assert.equal(empty.health.runs, "none in 24 h");
    assert.equal(empty.permission, null);
    const good = await started({ [graphql]: repoPage([]) }, {
      42: object({
        ...emptyStatus, records: [finished("ann/app", 1, 3000, "success")],
      }),
    });
    const ran = validRepo(
      (await view(good.h, good.access, "view_repo", { repo: "ann/app" })).data);
    assert.equal(ran.health.runs, "success");
  });

  it("does not count an Issue with only closed blockers as blocked", async () => {
    const { h, access } = await started({
      [graphql]: repoPage([
        node("ann/app", 1, { blockedBy: [{ number: 7, state: "CLOSED" }] }),
      ]),
    });
    const { text, data } = await view(h, access, "view_repo", { repo: "ann/app" });
    const repo = validRepo(data);
    assert.equal(repo.summary.blocked, 0);
    assert.equal(repo.summary.issues[0].openBlockers, 0);
    assert.match(text, /blocked by an open Issue: 0\./);
  });

  it("answers the Issues without a status", async () => {
    const cases: [Record<string, Reply>, string][] = [
      [{ "GET /user/installations": installationsOf([1, "x"]) }, "NOT_INSTALLED"],
      [{ "GET /user/installations": { status: 500 } }, "GITHUB_UNAVAILABLE"],
      [{}, "NOT_IN_INSTALLATION"],
    ];
    for (const [routes, expected] of cases) {
      const { h, access } = await started(
        { [graphql]: repoPage([node("ann/app", 1)]), ...routes },
        { 42: () => Promise.resolve(
          json(403, { code: "NOT_IN_INSTALLATION", message: "no" })) });
      const { text, data } =
        await view(h, access, "view_repo", { repo: "ann/app" });
      const repo = validRepo(data);
      assert.equal(code(repo.lastJobError), expected);
      assert.equal(code(repo.issues[0].jobsError), expected);
      assert.equal(repo.health.runs, null);
      assert.equal(repo.health.worker.answered, false);
      assert.equal(code(repo.health.worker.error), expected);
      assert.match(text, /Worker: no status\./);
      assert.match(text, new RegExp(`status \\(${expected}\\)`));
    }
  });

  it("cuts the list after four pages", async () => {
    const pages = [1, 2, 3, 4].map((n) => repoPage([node("ann/app", n)], true));
    const { h, access } = await started(
      { [graphql]: pages }, { 42: object(emptyStatus) });
    const repo = validRepo(
      (await view(h, access, "view_repo", { repo: "ann/app" })).data);
    assert.equal(repo.truncated, true);
    assert.equal(repo.issues.length, 4);
  });

  it("refuses a repository the user cannot see, or another host", async () => {
    const { h, access } = await started({
      [graphql]: ok({ data: { repository: null }, errors: [{ type: "NOT_FOUND" }] }),
    });
    for (const [repo, expected] of [
      ["ann/none", /^NOT_FOUND/], ["gitlab.com/a/b", /^INVALID_ARGUMENT/],
    ] as const) {
      const { result } = await tool(h, access, "view_repo", { repo });
      assert.equal(result.isError, true);
      assert.match(result.content[0].text, expected);
    }
  });
});

const ann = { id: 100, login: "ann" };
const bo = { id: 101, login: "bo" };

/** The Worker's own object of installation 42, whose GitHub knows `user`. */
async function installation() {
  const fake = fakeWorker({
    routes: { "GET /user": ok(ann), ...settingRoutes() },
    config: appConfig,
  });
  await registerRepo(fake);
  const key = await checkIn(fake);
  const socket = await connect(fake, key);
  await addJob(fake, key,
    { repo: "acme/app", issue: 1, stage: "shape", assignee: ann.id });
  await done(fake, key, jobIds(socket)[0] as string);
  await addJob(fake, key,
    { repo: "acme/app", issue: 2, stage: "shape", assignee: ann.id });
  let user = ann;
  const real = fake.deps.fetch;
  fake.deps.fetch = (input, init) => (input as string).endsWith("/user")
    ? Promise.resolve(Response.json(user))
    : real(input, init);
  const object = async (request: Request) => {
    try {
      return await route(fake.service, request);
    } catch (error) {
      return failure(error);
    }
  };
  return { object, as: (next: typeof ann) => (user = next) };
}

describe("view_hosts", () => {
  it("is the WorkerReport of what the user may see", async () => {
    const worker = await installation();
    const { h, access } = await started({
      "GET /user/installations": installationsOf([42, "acme"]),
      "GET /user/memberships/orgs/acme": [
        ok({ state: "active", role: "admin" }),
        ok({ state: "active", role: "member" }),
      ],
      [graphql]: ok({ data: { repository: { i0: { state: "OPEN" } } } }),
    }, { 42: worker.object });
    const admin = await view(h, access, "view_hosts", { org: "acme" });
    validReport(admin.data);
    const report = admin.data as Row & Record<"hosts" | "jobs" | "records", Row[]>;
    assert.deepEqual(
      [report.url, report.installation, report.owner, report.repos],
      ["https://w.example", 42, "acme",
        [{ repo: "acme/app", worker: "https://w.example" }]]);
    assert.equal(report.reposError, undefined);
    assert.deepEqual(
      [report.hosts.length, report.jobs.length, report.records.length], [1, 1, 1]);
    assert.match(report.records[0].startedAt as string, /^1970-.*Z$/);
    assert.equal(admin.text, [
      "Stations of acme: 1 of 1 online, 1 of 1 concurrent jobs busy.",
      "Queue: 0 queued, 1 running.",
      "Finished in 24 h: 0 succeeded, 1 failed, 0 stopped (Issue closed).",
    ].join("\n"));
    worker.as(bo);
    const member = await view(h, access, "view_hosts", { org: "acme" });
    validReport(member.data);
    const seen = member.data as Row & Record<"hosts" | "jobs" | "records", Row[]>;
    assert.deepEqual([seen.hosts, seen.jobs, seen.records], [[], [], []]);
    // A member is told of their own registrations.
    assert.deepEqual(member.data.repos, report.repos);
  });

  it("reports a status it cannot read", async () => {
    const { h, access } = await started({}, {
      42: () => Promise.resolve(failure(new Error("storage failed"))),
    });
    const { text, data } = await view(h, access, "view_hosts");
    valid(data, "status.WorkerReport");
    assert.equal(code(data.statusError), "WORKER_FAILED");
    assert.equal(data.queue, undefined);
    assert.equal(data.repos, null);
    assert.equal(code(data.reposError), "WORKER_FAILED");
    assert.equal(text,
      "Stations of ann.\nnot read: status (WORKER_FAILED), repositories (WORKER_FAILED)");
  });

  it("refuses an account without the App", async () => {
    const { h, access } = await started();
    const { result } = await tool(h, access, "view_hosts", { org: "acme" });
    assert.match(result.content[0].text, /^NOT_INSTALLED/);
  });
});

describe("the subrequest limit", () => {
  const context = (used: number, routes: Record<string, Reply | Reply[]>) => {
    const h = harness({}, { 42: object(emptyStatus) });
    const deps = fakeDeps({
      "GET /user": ok(ann),
      "GET /app": ok({ slug: "nibfin" }),
      "GET /user/installations": installationsOf([42, "ann"]),
      ...routes,
    });
    return {
      deps,
      env: h.env,
      app: readConfig(h.env),
      origin: "https://w.example",
      count: { used },
      userId: 7,
    };
  };

  it("reads no pending history that would not fit", async () => {
    const person = await personView(context(47, {
      [graphql]: found([node("ann/app", 1, { labels: ["scope", "pending"] })]),
    }), "ghu_x");
    assert.equal(
      person.issues[0].issue.pendingCommentError?.code, "SUBREQUESTS_LIMITED");
  });

  it("asks no status and reads no further page that would not fit", async () => {
    const person = await personView(context(46, {
      [graphql]: found([node("ann/app", 1)]),
    }), "ghu_x");
    assert.equal(person.issues[0].issue.jobsError?.code, "SUBREQUESTS_LIMITED");
    const repo = await repoView(context(49, {
      [graphql]: repoPage([node("ann/app", 1)], true),
    }), "ghu_x", "ann/app");
    assert.equal(repo.issuesError?.code, "SUBREQUESTS_LIMITED");
    assert.equal(repo.error?.code, "SUBREQUESTS_LIMITED");
    assert.equal(repo.truncated, true);
    const hosts = await hostsView(context(45, {}), "ghu_x", undefined);
    assert.equal(
      "statusError" in hosts && hosts.statusError.code, "SUBREQUESTS_LIMITED");
  });
});
