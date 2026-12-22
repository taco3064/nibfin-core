// The quality review tools, run through the MCP endpoint over a fake GitHub GraphQL,
// installation listings and installation objects.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import "./fake-cloudflare.test.ts";
import { call, harness, rpc, signedIn } from "./fake-mcp.test.ts";
import { emptyTally, qualityCursor } from "./quality-tally.ts";

let logMock: ReturnType<typeof mock.method>;
beforeEach(() => {
  logMock = mock.method(console, "log", () => {});
});
afterEach(() => logMock.mock.restore());

/** The harness clock. */
const now = Date.parse("2026-12-13T12:00:00Z");

interface Variables {
  owner: string;
  name: string;
  number: number;
  after: string | null;
  since: string;
}

interface World {
  /** How many installations the user reaches; the first is `ann`'s. */
  installations?: number;
  repos?: string[];
  /** What the listing says it holds, when more than it lists. */
  total?: number;
  /** The page of the listing that holds `repos`, after full pages of others. */
  reposOnPage?: number;
  projects?: object[];
  graphql?: (variables: Variables) => object;
  /** An answer given instead of a GitHub read. */
  instead?: (url: URL, variables?: Variables) => Response | undefined;
}

const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status });

async function world(given: World = {}) {
  const { repos = ["ann/app", "ann/web"], installations = 1, reposOnPage = 1 } = given;
  const asked: Variables[] = [];
  const h = harness({}, {
    42: () => Promise.resolve(reply({ projects: given.projects ?? [] })),
  });
  h.deps.clock.now = now;
  const { access } = await signedIn(h);
  const before = h.deps.fetch;
  h.deps.fetch = ((input: string, init?: RequestInit) => {
    const url = new URL(input);
    const listing = url.pathname === "/user/installations/42/repositories";
    const page = Number(url.searchParams.get("page") ?? 1);
    const variables = url.pathname === "/graphql"
      ? (JSON.parse(init!.body as string) as { variables: Variables }).variables
      : undefined;
    const github = variables !== undefined || listing ||
      url.pathname === "/user" || url.pathname === "/user/installations";
    if (!github) {
      return before(input, init);
    }
    const other = given.instead?.(url, variables);
    if (other !== undefined) {
      return Promise.resolve(other);
    }
    if (variables !== undefined) {
      asked.push(variables);
      return Promise.resolve(reply(given.graphql!(variables)));
    }
    if (url.pathname === "/user") {
      return before(input, init);
    }
    if (listing) {
      const listed = page === reposOnPage
        ? repos.map((fullName, i) => ({ id: 4200 + i, full_name: fullName }))
        : Array.from({ length: 100 }, (_, i) =>
            ({ id: i + 9000, full_name: `x/r${page}-${i}` }));
      return Promise.resolve(reply({
        total_count: given.total ?? (reposOnPage - 1) * 100 + repos.length,
        repositories: listed,
      }));
    }
    const all = Array.from({ length: installations }, (_, i) => ({
      id: 42 + i,
      account: { login: i === 0 ? "ann" : `o${i}`, type: "User" },
    }));
    return Promise.resolve(reply({
      installations: all.slice((page - 1) * 100, page * 100),
    }));
  }) as typeof fetch;
  const run = (name: string, args: object = {}) =>
    rpc(h, access, call("tools/call", { name, arguments: args }));
  return { run, asked };
}

type Test = Awaited<ReturnType<typeof world>>;

interface Result {
  content: { text: string }[];
  structuredContent: Record<string, unknown>;
  isError?: boolean;
}

async function result(w: Test, name: string, args: object = {}): Promise<Result> {
  const answer = await (await w.run(name, args)).json() as { result: Result };
  return answer.result;
}

async function ok<T>(w: Test, name: string, args: object = {}): Promise<T> {
  const found = await result(w, name, args);
  assert.equal(found.isError, undefined, found.content[0].text);
  return found.structuredContent as T;
}

const refused = async (w: Test, name: string, args: object = {}) =>
  (await result(w, name, args)).structuredContent.code;

const at = (day: number, hour = 0, minute = 0) =>
  new Date(Date.UTC(2026, 11, day, hour, minute)).toISOString();

interface Recorded {
  number: number;
  created: string;
  closed?: string;
  labels?: string[];
  /** `pending` labelled (`+`) and unlabelled (`-`) events. */
  pending?: ["+" | "-", string][];
  reopened?: string[];
  eventsCut?: boolean;
  reopensCut?: boolean;
}

/** An Issue as the metrics query answers it. */
function node(issue: Recorded) {
  const { number, created, closed, labels = ["delivered"] } = issue;
  return {
    number,
    title: `Issue ${number}`,
    url: `https://github.com/ann/app/issues/${number}`,
    state: closed === undefined ? "OPEN" : "CLOSED",
    createdAt: created,
    closedAt: closed ?? null,
    labels: { nodes: labels.map((name) => ({ name })) },
    pendingEvents: {
      pageInfo: { hasNextPage: issue.eventsCut === true },
      nodes: [
        { __typename: "LabeledEvent", createdAt: created, label: { name: "scope" } },
        ...(issue.pending ?? []).map(([sign, createdAt]) => ({
          __typename: sign === "+" ? "LabeledEvent" : "UnlabeledEvent",
          createdAt,
          label: { name: "pending" },
        })),
      ],
    },
    reopens: {
      pageInfo: { hasNextPage: issue.reopensCut === true },
      nodes: (issue.reopened ?? []).map((createdAt) => ({ createdAt })),
    },
  };
}

const pageOf = (issues: Recorded[], end?: string) => ({
  data: {
    repository: {
      issues: {
        pageInfo: { hasNextPage: end !== undefined, endCursor: end ?? null },
        nodes: issues.map(node),
      },
    },
  },
});

const recorded: Recorded[] = [
  {
    number: 1,
    created: at(6),
    closed: at(10, 10),
    pending: [
      // Begun before the window, then one ended by the delivery.
      ["+", at(6, 23)], ["-", at(7, 1)],
      ["+", at(10, 7)], ["+", at(10, 8)],
      // After the close: ignored.
      ["+", at(11)], ["-", at(11, 1)],
    ],
  },
  {
    number: 2,
    created: at(7),
    closed: at(8),
    pending: [["-", at(7, 0, 30)], ["+", at(7, 1)], ["-", at(7, 3)]],
  },
  { number: 3, created: at(9), closed: at(11), labels: ["scope"] },
  { number: 4, created: at(1), reopened: [at(8, 5), at(11, 5)] },
  { number: 5, created: at(10), closed: at(10, 20) },
  // Closed after the period: in neither of its two.
  { number: 6, created: at(9), closed: at(13, 1) },
];

const period = { repo: "ann/app", from: "2026-12-10", to: "2026-12-12" };

interface Block {
  delivered: number;
  lead_time_median_hours: number | null;
  pending_share: { numerator: number; denominator: number; value: number | null };
  pending_median_hours: number | null;
  reopens: number;
  complete: boolean;
  incomplete?: { code: string }[];
}

interface Metrics {
  from: string;
  to: string;
  time_zone: string;
  scope: object;
  period: Block & { days: (Block & { date: string })[] };
  previous: Block & { from: string; to: string; days: (Block & { date: string })[] };
  closed: { repo: string; number: number; delivered: boolean }[];
  complete: boolean;
  repos?: { repo: string; period: Block; previous: Block }[];
  next_cursor?: string;
}

/** A part the read goes on from. */
interface Part {
  complete: boolean;
  progress: {
    repos: { finished: number; total: number };
    issues_read: number;
    delivered: { period: number; previous: number };
  };
  stopped: { code: string }[];
  closed: Metrics["closed"];
  next_cursor?: string;
}

const metrics = (w: Test, args: object) => ok<Metrics>(w, "quality_metrics", args);

const figures = (block: Block) => [
  block.delivered,
  block.lead_time_median_hours,
  [block.pending_share.numerator, block.pending_share.denominator,
    block.pending_share.value],
  block.pending_median_hours,
  block.reopens,
];

const codes = (block: Block) => block.incomplete?.map(({ code }) => code);

const stopped = (part: Part) => part.stopped.map(({ code }) => code);

/** Follows `next_cursor` to the last part; the earlier ones are only progress. */
async function followed(w: Test, args: object) {
  const parts: Part[] = [];
  let answer = await ok<Metrics & Part>(w, "quality_metrics", args);
  while (answer.next_cursor !== undefined) {
    parts.push(answer);
    answer = await ok<Metrics & Part>(
      w, "quality_metrics", { cursor: answer.next_cursor });
  }
  return { parts, last: answer as Metrics };
}

const decoded = (cursor: string) =>
  JSON.parse(Buffer.from(cursor, "base64url").toString()) as object;

const encoded = (data: object) =>
  Buffer.from(JSON.stringify(data)).toString("base64url");

describe("quality_guide", () => {
  it("answers the method and the report format of the review", async () => {
    const w = await world();
    const guide = await ok<{ method: string; report_format: string }>(
      w, "quality_guide");
    const method = guide.method.replaceAll("\n", " ");
    for (const point of [
      "quality_metrics", "view_delivered", "issue_read", "Never estimate",
      "every Issue closed in the period", "Counts are no conclusion",
      "followed to the bottom", "same root cause patched Issue by Issue",
      "shared place", "reopened", "symptom fixed, or the cause",
      "how many times", "Issue numbers", "Nibfin flow", "own lessons", "`extend`",
      "Proposal", "does not write them back", "own Claude Code",
      "Nibfin MCP plugin", "maintenance pull request",
    ]) {
      assert.ok(method.includes(point), point);
    }
    const headings = ["1. Conclusion", "2. Decisions for the user", "\"none\"",
      "3. Repeated patterns", "4. Numbers", "previous period of the same length",
      "5. Examples", "only once", "leave out what worked"];
    const places = headings.map((heading) => guide.report_format.indexOf(heading));
    assert.ok(places.every((place) => place >= 0), String(places));
    assert.deepEqual(places, [...places].sort((a, b) => a - b));
    assert.doesNotMatch(`${guide.method}${guide.report_format}`,
      /taco3064|nibfin-core|gh-nibfin|nibfin-e2e|nibfin-plugin|[\w-]+\/[\w-]+#/);
  });
});

interface Read {
  body?: string;
  comments: { author: string | null; body: string }[];
  comments_total: number;
  complete: boolean;
  next_cursor?: string;
}

const issuePage = (bodies: string[], hasNextPage = false, over: object = {}) => ({
  data: {
    repository: {
      issueOrPullRequest: {
        __typename: "Issue",
        number: 7,
        title: "Fix it",
        url: "https://github.com/ann/app/issues/7",
        state: "CLOSED",
        stateReason: "COMPLETED",
        createdAt: at(1),
        closedAt: at(2),
        body: "The text",
        labels: { nodes: [{ name: "delivered" }] },
        comments: {
          totalCount: 3,
          edges: bodies.map((body, i) => ({
            cursor: `c${i}`,
            node: {
              author: i === 0 ? null : { login: "ann" },
              createdAt: at(1, i),
              url: `u${i}`,
              body,
            },
          })),
          pageInfo: { hasNextPage },
        },
        ...over,
      },
    },
  },
});

const issue7 = { repo: "ann/app", issue: 7 };

describe("issue_read", () => {
  it("answers the Issue with its body and pages its comments", async () => {
    const w = await world({
      graphql: ({ after }) => after === null
        ? issuePage(["one", "two"], true)
        : issuePage(["three"]),
    });
    const first = await ok<Read & Record<string, unknown>>(w, "issue_read", issue7);
    assert.deepEqual(
      [first.title, first.state, first.state_reason, first.labels, first.created_at,
        first.closed_at, first.body, first.comments_total, first.complete],
      ["Fix it", "CLOSED", "COMPLETED", ["delivered"], at(1), at(2), "The text", 3,
        false]);
    assert.deepEqual(first.comments.map(({ author, body }) => [author, body]),
      [[null, "one"], ["ann", "two"]]);
    const next = await ok<Read>(
      w, "issue_read", { ...issue7, cursor: first.next_cursor });
    assert.equal(next.body, undefined);
    assert.deepEqual([next.comments[0].body, next.complete, next.next_cursor],
      ["three", true, undefined]);
    assert.deepEqual(w.asked.map(({ after }) => after), [null, "c1"]);
  });

  it("takes comments up to 64 KiB of bodies, and at least one", async () => {
    const long = "x".repeat(70 * 1024);
    const w = await world({ graphql: () => issuePage([long, "two"]) });
    const answer = await ok<Read>(w, "issue_read", issue7);
    assert.equal(answer.comments.length, 1);
    assert.equal(answer.comments[0].body, long);
    assert.equal(answer.complete, false);
    assert.equal((decoded(answer.next_cursor!) as { after: string }).after, "c0");
  });

  it("leaves long hidden data out unless `raw`", async () => {
    const data = `<!-- usage-data:${"A".repeat(70 * 1024)} -->`;
    const written = `<!-- nibfin:usage -->${data}`;
    const shown =
      `<!-- nibfin:usage --><!-- removed: ${data.length} characters -->`;
    const w = await world({
      graphql: () => issuePage([written, "two"], false, { body: written }),
    });
    const answer = await ok<Read>(w, "issue_read", issue7);
    assert.equal(answer.body, shown);
    // The 64 KiB are counted on what is answered, so the next comment fits.
    assert.deepEqual(answer.comments.map(({ body }) => body), [shown, "two"]);
    const raw = await ok<Read>(w, "issue_read", { ...issue7, raw: true });
    assert.equal(raw.body, written);
    assert.deepEqual(raw.comments.map(({ body }) => body), [written]);
    const bad: unknown =
      await (await w.run("issue_read", { ...issue7, raw: "yes" })).json();
    assert.deepEqual((bad as { error: object }).error,
      { code: -32602, message: "Invalid argument: raw" });
  });

  it("refuses a pull request and what cannot be seen", async () => {
    const answers: [object, string][] = [
      [{ data: { repository: { issueOrPullRequest: { __typename: "PullRequest" } } } },
        "INVALID_ARGUMENT"],
      [{ data: { repository: { issueOrPullRequest: null } },
        errors: [{ type: "NOT_FOUND" }] }, "NOT_FOUND"],
      [{ data: { repository: null }, errors: [{ type: "NOT_FOUND" }] }, "NOT_FOUND"],
      [{ ...issuePage([]), errors: [{ type: "NOT_FOUND" }] }, "NOT_FOUND"],
      [issuePage([], false, { comments: {} }), "GITHUB_UNAVAILABLE"],
    ];
    for (const [answer, code] of answers) {
      const w = await world({ graphql: () => answer });
      assert.equal(await refused(w, "issue_read", issue7), code);
    }
    const failing = await world({ instead: () => reply({}, 500) });
    assert.equal(await refused(failing, "issue_read", issue7), "GITHUB_UNAVAILABLE");
  });

  it("refuses a cursor of another call", async () => {
    const w = await world();
    const own = { v: 1, repo: "ann/app", issue: 7, after: "c1" };
    for (const cursor of [
      "!", encoded({ ...own, v: 2 }), encoded({ ...own, repo: "ann/web" }),
      encoded({ ...own, repo: 1 }), encoded({ ...own, issue: 8 }),
      encoded({ ...own, after: null }), encoded({ ...own, after: "a b" }),
    ]) {
      assert.equal(await refused(w, "issue_read", { ...issue7, cursor }),
        "CURSOR_INVALID");
    }
  });
});

describe("quality_metrics", () => {
  it("answers each day, the period and the period before it", async () => {
    const w = await world({ graphql: () => pageOf(recorded) });
    const found = await result(w, "quality_metrics", period);
    const answer = found.structuredContent as unknown as Metrics;
    assert.equal(answer.complete, true);
    assert.deepEqual(answer.scope, { org: "ann", repo: "ann/app" });
    assert.deepEqual([answer.from, answer.to, answer.time_zone],
      [at(10), "2026-12-12T23:59:59.999Z", "UTC"]);
    // Leads of 106 h and 20 h; spells of 2 h and 3 h.
    assert.deepEqual(figures(answer.period), [2, 63, [1, 2, 0.5], 5, 1]);
    assert.deepEqual(answer.period.days.map((day) => [day.date, figures(day)]), [
      ["2026-12-10", [2, 63, [1, 2, 0.5], 5, 0]],
      ["2026-12-11", [0, null, [0, 0, null], null, 1]],
      ["2026-12-12", [0, null, [0, 0, null], null, 0]],
    ]);
    assert.deepEqual([answer.previous.from, answer.previous.to],
      ["2026-12-07T00:00:00.001Z", at(10)]);
    assert.deepEqual(figures(answer.previous), [1, 24, [1, 1, 1], 2, 1]);
    assert.deepEqual(answer.previous.days.map((day) => [day.date, day.delivered]),
      [["2026-12-07", 0], ["2026-12-08", 1], ["2026-12-09", 0]]);
    assert.deepEqual(
      answer.closed.map(({ number, delivered }) => [number, delivered]),
      [[1, true], [5, true], [3, false]]);
    assert.equal(answer.repos, undefined);
    assert.equal(answer.next_cursor, undefined);
    assert.equal(w.asked[0].since, "2026-12-07T00:00:00.001Z");
    const lines = found.content[0].text.split("\n");
    assert.equal(lines.length, 8);
    assert.equal(lines[0], `Period ${at(10)} to 2026-12-12T23:59:59.999Z (UTC): ` +
      "delivered 2, median lead time 63 h, pending share 1/2 (0.5), median pending " +
      "time 5 h, reopens 1");
    assert.match(lines[2], /^2026-12-11: delivered 0, median lead time n\/a h/);
    assert.match(lines[4], /^Previous period from .*: delivered 1,/);
    assert.match(lines[6], /^Previous 2026-12-08: delivered 1,/);
    assert.deepEqual(JSON.parse(found.content[1].text), answer);
  });

  it("cuts days in the zone", async () => {
    const w = await world({
      graphql: () => pageOf([
        { number: 1, created: at(9), closed: "2026-12-10T15:59:59Z" },
        { number: 2, created: at(9), closed: "2026-12-10T16:00:00Z" },
      ]),
    });
    const answer = await metrics(w, { ...period, time_zone: "Asia/Taipei" });
    assert.equal(answer.from, "2026-12-09T16:00:00.000Z");
    assert.deepEqual(answer.period.days.map((day) => [day.date, day.delivered]),
      [["2026-12-10", 1], ["2026-12-11", 1], ["2026-12-12", 0]]);
  });

  it("has no previous days for a period of no length", async () => {
    const w = await world({ graphql: () => pageOf([]) });
    const answer = await metrics(w, { repo: "ann/app", from: at(12), to: at(12) });
    assert.deepEqual(answer.previous.days, []);
  });

  it("takes up to 7 days and exactly one scope", async () => {
    const w = await world({ graphql: () => pageOf([]) });
    const answer = await metrics(w, { repo: "ann/app" });
    assert.equal(answer.period.days.length, 7);
    for (const args of [
      { repo: "ann/app", from: "2026-12-06", to: "2026-12-13" },
      {},
      { org: "ann" },
      { repo: "ann/app", project: "p1" },
      { repo: "ann/app", org: "acme" },
      { repo: "ann/app", time_zone: "Mars/Base" },
    ]) {
      assert.equal(await refused(w, "quality_metrics", args), "INVALID_ARGUMENT",
        JSON.stringify(args));
    }
    assert.equal(await refused(w, "quality_metrics", { repo: "ann/no" }), "NOT_FOUND");
  });

  const projects = [{
    id: "p1",
    name: "P",
    repos: [{ id: 4201, name: "ann/web" }, { id: 4200, name: "ann/app" }],
  }];

  it("reads a project's repositories", async () => {
    const w = await world({
      projects,
      graphql: ({ name }) => pageOf([
        { number: name === "app" ? 1 : 2, created: at(9), closed: at(10) },
      ]),
    });
    const answer = await metrics(w, { ...period, repo: undefined, project: "p1" });
    assert.deepEqual(answer.scope, { org: "ann", project: "p1" });
    assert.deepEqual(answer.closed.map(({ repo, number }) => [repo, number]),
      [["ann/app", 1], ["ann/web", 2]]);
    assert.equal(answer.period.delivered, 2);
  });

  const one = (number: number): Recorded => ({
    number, created: at(1, number), closed: at(10, number),
    pending: [["+", at(9)]], reopened: [at(11)],
  });

  const given = { from: period.from, to: period.to, project: "p1" };

  /** Issues of both periods, two of them with `pending`, and a reopening. */
  const varied: Recorded[] = [
    { number: 11, created: at(6), closed: at(8, 1, 10) },
    { number: 12, created: at(7), closed: at(8), pending: [["+", at(7, 1)]] },
    { number: 13, created: at(8), closed: at(10, 0, 7), reopened: [at(11)] },
    { number: 14, created: at(9), closed: at(10, 5), pending: [["+", at(9, 23)]] },
    { number: 15, created: at(9, 3), closed: at(11, 9, 41) },
    { number: 16, created: at(9, 4), closed: at(12, 2), pending: [["+", at(12)]] },
  ];
  const web: Recorded[] = [
    { number: 21, created: at(9), closed: at(10, 17) },
    { number: 22, created: at(9, 1), closed: at(9, 2, 20) },
  ];

  /** The `app` Issues one a page, each page repeating the one before it. */
  const paged = ({ name, after }: Variables) => {
    if (name === "web") {
      return pageOf(web);
    }
    const i = Number(after?.slice(1) ?? 0);
    return pageOf(varied.slice(Math.max(0, i - 1), i + 1),
      i + 1 < varied.length ? `a${i + 1}` : undefined);
  };

  it("answers a read in parts as it answers one read", async () => {
    const whole = await world({
      projects,
      graphql: ({ name }) => pageOf(name === "web" ? web : varied),
    });
    const single = await metrics(whole, given);
    assert.equal(single.next_cursor, undefined);
    const w = await world({ projects, graphql: paged });
    const { parts, last } = await followed(w, given);
    assert.equal(parts.length, 1);
    const answered = ({ period, previous, repos, complete }: Metrics) =>
      ({ period, previous, repos, complete });
    assert.deepEqual(answered(last), answered(single));
    assert.equal(last.complete, true);
    assert.deepEqual(
      [...parts.flatMap(({ closed }) => closed), ...last.closed], single.closed);
    assert.deepEqual([last.from, last.to, last.scope],
      [single.from, single.to, single.scope]);
    assert.deepEqual(
      single.repos!.map(({ repo, period, previous }) =>
        [repo, period.delivered, previous.delivered]),
      [["ann/app", 4, 2], ["ann/web", 1, 1]]);
    assert.equal(single.repos![1].previous.lead_time_median_hours, 1.3);
  });

  it("answers only its progress in an intermediate part", async () => {
    const w = await world({ projects, graphql: paged });
    const found = await result(w, "quality_metrics", given);
    const part = found.structuredContent as unknown as Part & Record<string, unknown>;
    assert.deepEqual(Object.keys(part), ["from", "to", "time_zone", "scope",
      "complete", "progress", "stopped", "closed", "next_cursor"]);
    assert.equal(part.complete, false);
    assert.deepEqual(part.progress, {
      repos: { finished: 0, total: 2 },
      issues_read: 4,
      delivered: { period: 2, previous: 2 },
    });
    assert.deepEqual(stopped(part), ["PAGE_CAP"]);
    assert.deepEqual(part.closed.map(({ number }) => number), [13, 14]);
    assert.match(found.content[0].text,
      /^Read so far: 0 of 2 repositories finished, 4 Issues.*PAGE_CAP/);
    const cursor = part.next_cursor!;
    // The same call named again is accepted, another is not.
    await metrics(w, { cursor, ...given, org: "ANN", time_zone: "utc" });
    for (const other of [
      { project: "p2" }, { repo: "ann/app" }, { org: "acme" },
      { from: "2026-12-11" }, { to: "2026-12-11" }, { time_zone: "Asia/Taipei" },
    ]) {
      assert.equal(await refused(w, "quality_metrics", { cursor, ...other }),
        "CURSOR_INVALID", JSON.stringify(other));
    }
    const miscopied = cursor.slice(0, 60) + (cursor[60] === "A" ? "B" : "A") +
      cursor.slice(61);
    assert.equal(await refused(w, "quality_metrics", { cursor: miscopied }),
      "CURSOR_INVALID");
  });

  it("keeps what no later part can clear on the last part", async () => {
    const w = await world({
      total: 900,
      projects: [{ id: "p1", name: "P", repos: [
        { id: 4200, name: "ann/gone" }, { id: 4201, name: "ann/app" },
        // Not in the listing, which is cut.
        { id: 4299, name: "ann/hidden" },
      ] }],
      repos: ["ann/gone", "ann/app"],
      graphql: (variables) => {
        if (variables.name === "gone") {
          return { data: { repository: null }, errors: [{ type: "NOT_FOUND" }] };
        }
        const i = Number(variables.after?.slice(1) ?? 0);
        return pageOf([{
          number: i + 1, created: at(9, i), closed: at(10, i), eventsCut: i === 0,
        }], i < 4 ? `a${i + 1}` : undefined);
      },
    });
    const { parts, last } = await followed(w, given);
    assert.deepEqual(stopped(parts[0]),
      ["NOT_FOUND", "PAGE_CAP", "LISTING_CAPPED", "ISSUE_EVENTS_CAPPED"]);
    const all = ["LISTING_CAPPED", "NOT_FOUND", "ISSUE_EVENTS_CAPPED"];
    assert.equal(last.complete, false);
    assert.deepEqual(codes(last.period), all);
    assert.deepEqual(codes(last.period.days[0]), all);
    assert.deepEqual(codes(last.previous), all.slice(0, 2));
    assert.deepEqual(last.repos!.map(({ repo, period }) => [repo, codes(period)]),
      [["ann/gone", all.slice(0, 2)], ["ann/app", all]]);
    // The figures cover what was read.
    assert.deepEqual(figures(last.period), [5, 24, [0, 5, 0], null, 0]);
  });

  it("ends the read when the values pass what a cursor carries", async () => {
    const many = Array.from({ length: 3000 }, (_, i) =>
      ({ number: i + 1, created: at(1), closed: at(10) }));
    const w = await world({
      graphql: ({ after }) => {
        const i = Number(after?.slice(1) ?? 0);
        return pageOf(i === 0 ? many : [], `a${i + 1}`);
      },
    });
    const answer = await metrics(w, period);
    assert.equal(answer.next_cursor, undefined);
    assert.equal(answer.complete, false);
    assert.deepEqual(codes(answer.period), ["CURSOR_CAPPED"]);
    assert.deepEqual(codes(answer.previous), ["CURSOR_CAPPED"]);
    assert.deepEqual(figures(answer.period), [3000, 216, [0, 3000, 0], null, 0]);
  });

  it("goes on in a repository, and refuses a cursor it did not make", async () => {
    const w = await world({ graphql: () => pageOf([one(1), one(2)]) });
    const own = {
      org: "ann", repo: "ann/app", from: at(10), to: at(12), time_zone: "UTC",
      id: 4200, after: null, created: at(1, 1), number: 1,
    };
    const made = (over: object) =>
      qualityCursor({ ...own, ...over }, emptyTally());
    const rest = await metrics(w, { cursor: made({}), repo: "Ann/App" });
    assert.deepEqual(rest.closed.map(({ number }) => number), [2]);
    assert.equal(rest.period.delivered, 1);
    for (const over of [
      { org: 1 }, { project: 1 }, { repo: 1 }, { project: "p1" },
      { repo: undefined }, { from: "x" }, { to: 1 }, { time_zone: 1 },
      { time_zone: "Mars/Base" }, { from: at(1) }, { id: "1" }, { after: 1 },
      { created: "x" }, { number: 1.5 },
    ]) {
      assert.equal(
        await refused(w, "quality_metrics", { cursor: made(over) }), "CURSOR_INVALID",
        JSON.stringify(over));
    }
    const outside = emptyTally();
    outside.repos.set("ann/app", {
      reopensCut: false,
      days: new Map([[6, { leads: [], pendings: [], reopens: 0, cut: false }]]),
    });
    for (const cursor of [
      qualityCursor(own, outside),
      // A cursor without a checksum.
      encoded({ v: 1, ...own }),
    ]) {
      assert.equal(
        await refused(w, "quality_metrics", { cursor }), "CURSOR_INVALID");
    }
  });

  /** A project read whose every GitHub read fails three times before it answers. */
  async function costly(redirected: (url: URL) => boolean, failures = false) {
    const repos = Array.from({ length: 5 }, (_, i) =>
      ({ id: 4200 + i, name: `ann/r${i}` }));
    const failed = new Map<string, number>();
    let page: Response | undefined;
    const w = await world({
      installations: 300,
      repos: repos.map(({ name }) => name),
      reposOnPage: 3,
      projects: [{ id: "p1", name: "P", repos }],
      instead: (url, variables) => {
        const key = `${url.href} ${variables?.name}`;
        const seen = failed.get(key) ?? 0;
        failed.set(key, seen + 1);
        // A followed redirect is a subrequest of its own.
        const followed = (answer: Response) =>
          Object.defineProperty(answer, "redirected", { value: true });
        if (seen % 4 < 3) {
          const failed = reply({}, 500);
          return failures && redirected(url) ? followed(failed) : failed;
        }
        if (!redirected(url)) {
          return undefined;
        }
        page = variables === undefined
          ? reply({
              total_count: 205,
              repositories: repos.map(({ id, name }) => ({ id, full_name: name })),
            })
          : reply(pageOf([one(1)]));
        return followed(page);
      },
      graphql: () => pageOf([one(1)]),
    });
    return metrics(w, { project: "p1" });
  }

  it("stops when no subrequest is left", async () => {
    // No room is left for a further page, or it runs out while a page is retried.
    const graphql = (url: URL) => url.pathname === "/graphql";
    const lastListing = (url: URL) =>
      url.searchParams.get("page") === "3" && url.pathname.endsWith("repositories");
    for (const [redirected, failures] of [
      [(url: URL) => graphql(url) || lastListing(url), false],
      [graphql, true],
    ] as const) {
      const answer = await costly(redirected, failures);
      const part = answer as unknown as Part;
      assert.deepEqual(stopped(part), ["SUBREQUESTS_LIMITED"]);
      assert.notEqual(part.next_cursor, undefined);
    }
  });

  it("asks to call again when nothing can be read any more", async () => {
    let second = false;
    let calls = 0;
    const failed = new Map<string, number>();
    const w = await world({
      installations: 300,
      reposOnPage: 3,
      // Every read fails three times; the token is refused at the fourth page.
      instead: (url, variables) => {
        const key = `${second} ${url.href} ${variables?.after}`;
        const seen = failed.get(key) ?? 0;
        failed.set(key, seen + 1);
        if (variables?.after === "a3" && !second) {
          calls += 1;
          second = calls === 4;
          return reply({}, 401);
        }
        return seen < 3 ? reply({}, 500) : undefined;
      },
      graphql: ({ after }) => pageOf([], `a${Number(after?.slice(1) ?? 0) + 1}`),
    });
    assert.equal(await refused(w, "quality_metrics", { repo: "ann/app" }), "TRY_AGAIN");
  });

  it("marks events that one read does not hold", async () => {
    const w = await world({
      graphql: () => pageOf([
        { number: 1, created: at(9), closed: at(10), eventsCut: true },
        { number: 2, created: at(9), closed: at(11) },
        { number: 3, created: at(9), eventsCut: true },
      ]),
    });
    const answer = await metrics(w, period);
    assert.equal(answer.complete, false);
    assert.deepEqual(answer.period.days.map(codes),
      [["ISSUE_EVENTS_CAPPED"], undefined, undefined]);
    assert.deepEqual(codes(answer.period), ["ISSUE_EVENTS_CAPPED"]);
    assert.equal(codes(answer.previous), undefined);
    assert.equal(answer.period.days[0].lead_time_median_hours, 24);
    assert.equal(answer.period.days[1].lead_time_median_hours, 48);
    const reopens = await world({
      graphql: () => pageOf([{ number: 4, created: at(9), reopensCut: true }]),
    });
    const cut = await metrics(reopens, period);
    assert.deepEqual([...cut.period.days, ...cut.previous.days].map(codes),
      Array.from({ length: 6 }, () => ["ISSUE_EVENTS_CAPPED"]));
  });

  it("marks what GitHub did not answer, with a cursor", async () => {
    const limited = {
      errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded" }],
    };
    const cases: [() => Response, string][] = [
      [() => reply(limited), "RATE_LIMITED"],
      [() => reply({ errors: [{ message: "API rate limit hit" }] }), "RATE_LIMITED"],
      [() => reply({ message: "You have exceeded a secondary rate limit" }, 403),
        "RATE_LIMITED"],
      [() => reply({}, 500), "GITHUB_UNAVAILABLE"],
      [() => reply({ data: { repository: { issues: {} } } }), "GITHUB_UNAVAILABLE"],
    ];
    for (const [answer, code] of cases) {
      const w = await world({
        instead: (url) => url.pathname === "/graphql" ? answer() : undefined,
      });
      const found = await ok<Part>(w, "quality_metrics", period);
      assert.deepEqual(stopped(found), [code]);
      assert.notEqual(found.next_cursor, undefined);
    }
  });

  it("names a repository that is gone or a cut listing", async () => {
    const gone = await world({
      graphql: () =>
        ({ data: { repository: null }, errors: [{ type: "NOT_FOUND" }] }),
    });
    const answer = await metrics(gone, period);
    assert.deepEqual(codes(answer.period), ["NOT_FOUND"]);
    assert.equal(answer.next_cursor, undefined);
    const long = await world({ total: 900, repos: ["ann/web"] });
    const hidden = await metrics(long, period);
    assert.deepEqual(codes(hidden.period), ["LISTING_CAPPED"]);
    assert.equal(hidden.next_cursor, undefined);
    const project = await world({ total: 900, projects, repos: [] });
    const none = await metrics(project, { project: "p1" });
    assert.deepEqual(codes(none.period), ["LISTING_CAPPED"]);
  });

  it("answers 401 for a refused token, not a part", async () => {
    const w = await world({
      instead: (url) => url.pathname === "/graphql" ? reply({}, 401) : undefined,
    });
    assert.equal((await w.run("quality_metrics", period)).status, 401);
  });
});
