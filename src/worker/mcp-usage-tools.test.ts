// The token usage tools, run through the MCP endpoint over a fake GitHub whose Issues
// hold usage and closing comments recorded from public nibfin-core Issues.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import "./fake-cloudflare.test.ts";
import { call, harness, type Harness, rpc, signedIn } from "./fake-mcp.test.ts";
import type { Reply } from "./fake-worker.test.ts";

let logMock: ReturnType<typeof mock.method>;
beforeEach(() => {
  logMock = mock.method(console, "log", () => {});
});
afterEach(() => logMock.mock.restore());

const recorded = (name: string) =>
  readFileSync(new URL(`./testdata/usage/${name}.md`, import.meta.url), "utf8");
const usage1099 = recorded("usage-1099");
const usage1091 = recorded("usage-1091");
const closing = recorded("delivered-1099");

const bot = 367379611;
const person = 100;
const repo = "acme/app";
/** The harness clock; the tools' default period ends here. */
const now = Date.parse("2026-12-13T12:00:00Z");

interface FakeComment {
  id: string;
  order: number;
  author: number | null;
  body: string;
  created: string;
  updated: string;
}

interface FakeIssue {
  number: number;
  created: string;
  labels: string[];
  comments: FakeComment[];
}

let serial = 0;
/** A comment written on 10 December; `body` by Nibfin unless `over` says otherwise. */
function comment(body: string, over: Partial<FakeComment> = {}): FakeComment {
  serial += 1;
  const created = new Date(Date.parse("2026-12-10T00:00:00Z") + serial * 1000);
  return {
    id: `IC_${serial}`,
    order: 3_000_000_000 + serial,
    author: bot,
    body,
    created: created.toISOString(),
    updated: created.toISOString(),
    ...over,
  };
}

const issue = (
  number: number,
  comments: FakeComment[],
  over: Partial<FakeIssue> = {},
): FakeIssue => ({
  number,
  created: new Date(Date.parse("2026-12-01T00:00:00Z") + number * 60_000).toISOString(),
  labels: [],
  comments,
  ...over,
});

/** A usage comment of one Deliver run with `output` tokens, and `retry` of them. */
function usage(output: number, retry = 0, padding = 0): string {
  const record = [{
    job: "j1", stage: "deliver", role: "writer", runs: 1, total: { output },
    retries: retry === 0 ? 0 : 1, retry: retry === 0 ? {} : { output: retry },
    used: [{ provider: "claude", model: "m1" }], partial: false, keys: ["s:1"],
  }];
  const encoded = Buffer.from(JSON.stringify(record)).toString("base64url");
  return `<!-- nibfin:usage -->\n${"x".repeat(padding)}\n<!-- usage-data:${encoded} -->`;
}

interface World {
  issues: FakeIssue[];
  /** The listing or Issue asked answers that there is no such repository. */
  hidden?: boolean;
  /** An answer given instead, for one query. */
  instead?: (query: string) => Reply | undefined;
}

const nodeOf = ({ id, order, author, created, updated }: FakeComment) => ({
  id,
  fullDatabaseId: String(order),
  createdAt: created,
  updatedAt: updated,
  author: author === null ? null : { databaseId: author },
});

function commentPage(comments: FakeComment[], after: unknown) {
  const at = typeof after === "string" ? Number(after.slice(1)) : 0;
  return {
    pageInfo: { hasNextPage: at + 100 < comments.length, endCursor: `m${at + 100}` },
    nodes: comments.slice(at, at + 100).map(nodeOf),
  };
}

const urlOf = (number: number) => `https://github.com/${repo}/issues/${number}`;

interface Variables {
  since: string;
  after: string | null;
  number: number;
  ids: string[];
}

function graphql(world: World, query: string, variables: Variables): object {
  const gone = { data: { repository: null }, errors: [{ type: "NOT_FOUND" }] };
  if (query.includes("nodes(ids:")) {
    const all = world.issues.flatMap((found) =>
      found.comments.map((value) => ({ value, found })));
    return {
      data: {
        nodes: variables.ids.map((id) => {
          const hit = all.find(({ value }) => value.id === id);
          return hit === undefined
            ? null
            : {
                id,
                url: `${urlOf(hit.found.number)}#${id}`,
                updatedAt: hit.value.updated,
                body: hit.value.body,
              };
        }),
      },
    };
  }
  if (world.hidden) {
    return gone;
  }
  const shown = (found: FakeIssue) => ({
    number: found.number,
    title: `Issue ${found.number}`,
    url: urlOf(found.number),
    createdAt: found.created,
    state: "OPEN",
    labels: { nodes: found.labels.map((name) => ({ name })) },
  });
  if (query.includes("issue(number:")) {
    const found = world.issues.find(({ number }) => number === variables.number);
    return found === undefined
      ? { data: { repository: { issue: null } }, errors: [{ type: "NOT_FOUND" }] }
      : {
          data: {
            repository: {
              issue: {
                ...shown(found),
                comments: commentPage(found.comments, variables.after),
              },
            },
          },
        };
  }
  const listed = world.issues.toSorted((a, b) => a.created.localeCompare(b.created));
  const at = variables.after === null ? 0 : Number(variables.after.slice(1));
  return {
    data: {
      repository: {
        issues: {
          pageInfo: { hasNextPage: at + 50 < listed.length, endCursor: `c${at + 50}` },
          nodes: listed.slice(at, at + 50).map((found) =>
            ({ ...shown(found), comments: commentPage(found.comments, null) })),
        },
      },
    },
  };
}

interface Made {
  path: string;
  auth: string;
  query: string;
  variables: Variables;
}

interface ToolResult {
  content: Array<{ text: string }>;
  structuredContent: Record<string, unknown>;
  isError?: boolean;
}

/** `GET /app` answering only on its fourth attempt, which uses up calls. */
const slowApp: Reply[] = [
  { status: 500 }, { status: 500 }, { status: 500 },
  { status: 200, body: { slug: "nibfin" } },
];

async function started(world: World, routes: Record<string, Reply | Reply[]> = {}) {
  const h = harness({
    "GET /app": { status: 200, body: { slug: "nibfin" } },
    "GET /users/nibfin%5Bbot%5D": {
      status: 200, body: { id: bot, login: "nibfin[bot]" },
    },
    ...routes,
  });
  h.deps.clock.now = now;
  const made: Made[] = [];
  const answer = h.deps.fetch;
  h.deps.fetch = (input, init) => {
    const url = new URL(input as string);
    const sent = init?.body === undefined || url.pathname !== "/graphql"
      ? { query: "", variables: {} }
      : JSON.parse(init.body as string) as { query: string; variables: object };
    const auth = new Headers(init?.headers).get("authorization")!;
    made.push({
      path: url.pathname, auth, query: sent.query,
      variables: sent.variables as Variables,
    });
    if (url.pathname !== "/graphql") {
      return answer(input, init);
    }
    const given = world.instead?.(sent.query);
    const reply = given ?? {
      status: 200, body: graphql(world, sent.query, sent.variables as Variables),
    };
    if (reply === "network") {
      return Promise.reject(new TypeError("fetch failed"));
    }
    return Promise.resolve(
      new Response(JSON.stringify(reply.body), { status: reply.status }));
  };
  const { access } = await signedIn(h);
  return { h, access, made };
}

type Session = Awaited<ReturnType<typeof started>>;

async function answerOf(
  { h, access }: { h: Harness; access: string },
  name: string,
  args: object,
) {
  return rpc(h, access, call("tools/call", { name, arguments: args }));
}

async function tool(session: Session, name: string, args: object = {}) {
  const answer = await answerOf(session, name, { repo, ...args });
  const { result } = await answer.json() as { result: ToolResult };
  return result;
}

interface Numbers {
  number: number;
}

interface Summary {
  complete: boolean;
  covered?: string;
  next_cursor?: string;
  since: string;
  until: string;
  issues_counted: number;
  skipped: Record<string, { count: number; urls: string[] }>;
  rows: Array<Record<string, unknown>>;
  total: { runs: number; tokens: Record<string, number>; retry_share: number };
  top_tokens: Numbers[];
  notes: string[];
}

async function data<T = Summary>(session: Session, name: string, args: object = {}) {
  const result = await tool(session, name, args);
  assert.ok(!result.isError, result.content[0].text);
  return result.structuredContent as T;
}

async function refusal(session: Session, name: string, args: object = {}) {
  const result = await tool(session, name, args);
  assert.equal(result.isError, true);
  return result.content[0].text;
}

const bodiesAsked = (made: Made[]) =>
  made.flatMap(({ query, variables }) =>
    query.includes("nodes(ids:") ? variables.ids : []);

/** Every part of a summary, following its cursor. */
async function parts(session: Session, args: object = {}) {
  const all: Summary[] = [];
  let cursor: string | undefined;
  do {
    const before = session.made.length;
    const part = await data(session, "usage_summary", { ...args, cursor });
    // The subrequests of one request, with its user token lookup.
    assert.ok(session.made.length - before < 50, "subrequests");
    all.push(part);
    cursor = part.next_cursor;
    assert.equal(part.complete, cursor === undefined);
    assert.ok(all.length < 30, "no progress");
  } while (cursor !== undefined);
  return all;
}

describe("usage_summary", () => {
  it("sums the recorded usage comments with the user's token", async () => {
    const session = await started({
      issues: [
        issue(1099, [
          comment(usage1099),
          comment("<!-- nibfin:shape -->\n## Goal"),
          comment(closing),
        ]),
        issue(1091, [comment(usage1091), comment("A question", { author: person })]),
      ],
    });
    const found = await data(session, "usage_summary");
    assert.equal(found.complete, true);
    assert.equal(found.since, "2026-12-06T12:00:00.000Z");
    assert.equal(found.until, "2026-12-13T12:00:00.000Z");
    assert.equal(found.issues_counted, 2);
    assert.equal(found.notes.length, 4);
    // The totals rows that the two usage comments themselves show.
    const shown = [usage1099, usage1091].map((body) =>
      /\| \*\*Total\*\*[^|]*\|([^`]*)\|/.exec(body)![1].split("|").map(Number));
    assert.equal(found.total.runs, shown[0][0] + shown[1][0]);
    assert.deepEqual(found.total.tokens, {
      uncached_input: shown[0][1] + shown[1][1],
      cache_read: shown[0][2] + shown[1][2],
      cache_write: shown[0][3] + shown[1][3],
      output: shown[0][4] + shown[1][4],
    });
    assert.deepEqual(found.top_tokens.map(({ number }) => number).toSorted(),
      [1091, 1099]);
    const [list] = session.made.filter(({ query }) => query.includes("filterBy"));
    assert.equal(list.variables.since, "2026-12-06T12:00:00.000Z");
    assert.doesNotMatch(list.query, /body/);
    for (const { path, auth } of session.made) {
      if (path === "/app") {
        assert.doesNotMatch(auth, /ghu_/);
      } else if (path === "/graphql" || path.startsWith("/users/")) {
        assert.equal(auth, "Bearer ghu_secret1");
      }
    }
  });

  it("takes the oldest usage comment Nibfin wrote and counts what it skips", async () => {
    const forged = comment(usage(7000), { author: person });
    const oldest = comment(usage(5));
    const session = await started({
      issues: [
        issue(1, [forged, oldest, comment(usage(900))]),
        issue(2, [comment("<!-- nibfin:usage -->\nedited")]),
        issue(3, [comment(usage(1), { author: null })]),
      ],
    });
    const found = await data(session, "usage_summary");
    assert.equal(found.issues_counted, 1);
    assert.equal(found.total.tokens.output, 5);
    assert.deepEqual(found.skipped, {
      unreadable: { count: 1, urls: [`${urlOf(2)}#${"IC_" + (serial - 1)}`] },
      other_author: { count: 1, urls: [`${urlOf(1)}#${forged.id}`] },
    });
  });

  it("names at most 10 of the comments it skips", async () => {
    const session = await started({
      issues: Array.from({ length: 12 }, (_, i) =>
        issue(i + 1, [comment("<!-- nibfin:usage -->\nedited")])),
    });
    const { skipped } = await data(session, "usage_summary");
    assert.equal(skipped.unreadable.count, 12);
    assert.equal(skipped.unreadable.urls.length, 10);
  });

  it("counts by the usage comment's last update in the period", async () => {
    const before = "2026-12-02T00:00:00Z";
    const later = comment(usage(1), { updated: "2026-12-12T00:00:00Z" });
    const early = comment(usage(2), { created: before, updated: before });
    const stale = comment("<!-- nibfin:shape -->", { updated: before });
    const session = await started({
      issues: [
        // Ran again after the period: it counts in the later one.
        issue(1, [later, comment("<!-- nibfin:shape -->")]),
        // Nothing of Nibfin's was updated in the period: no body is read.
        issue(2, [stale, comment("Thanks", { author: person })]),
        // Another comment of Nibfin's is in the period, the usage comment is not.
        issue(3, [early, comment("<!-- nibfin:shape -->")]),
        issue(4, [comment(usage(8))]),
      ],
    });
    const found = await data(session, "usage_summary",
      { since: "2026-12-09", until: "2026-12-11" });
    assert.equal(found.until, "2026-12-11T23:59:59.999Z");
    assert.equal(found.issues_counted, 1);
    assert.equal(found.total.tokens.output, 8);
    assert.ok(!bodiesAsked(session.made).includes(stale.id));
  });

  it("orders comments written at the same time by their id", async () => {
    const at = "2026-12-10T00:00:00Z";
    const first = comment(usage(2), { order: 1, created: at });
    const session = await started({
      issues: [issue(1, [comment(usage(9), { order: 2, created: at }), first])],
    });
    assert.equal((await data(session, "usage_summary")).total.tokens.output, 2);
  });

  it("reads further pages of an Issue's comments", async () => {
    const chatter = Array.from({ length: 100 }, () =>
      comment("Hello", { author: person, updated: "2026-12-01T00:00:00Z" }));
    const session = await started({
      issues: [issue(1, [...chatter, comment(usage(3))])],
    });
    const found = await data(session, "usage_summary");
    assert.equal(found.total.tokens.output, 3);
  });

  it("stops after 4 pages of Issues and goes on from its cursor", async () => {
    const session = await started({
      issues: Array.from({ length: 230 }, (_, i) => issue(i + 1, [comment(usage(1))])),
    });
    const all = await parts(session, { since: "2026-12-07", until: "2026-12-13" });
    assert.deepEqual(all.map((part) => part.issues_counted), [200, 30]);
    assert.equal(all[0].covered, issue(200, []).created);
    assert.equal(all[1].since, all[0].since);
    // A date given again must be the cursor's.
    const cursor = all[0].next_cursor;
    const same = await data(session, "usage_summary",
      { cursor, since: "2026-12-07", until: "2026-12-13" });
    assert.equal(same.issues_counted, 30);
    for (const args of [{ since: "2026-12-08" }, { until: "2026-12-12" }]) {
      assert.match(await refusal(session, "usage_summary", { cursor, ...args }),
        /^INVALID_ARGUMENT/);
    }
  });

  it("stops at the bytes' budget and neither repeats nor skips an Issue", async () => {
    const session = await started({
      issues: Array.from({ length: 45 }, (_, i) =>
        issue(i + 1, [comment(usage(1, 0, 20_000))])),
    });
    const all = await parts(session);
    assert.ok(all.length > 1);
    assert.equal(all[0].issues_counted, 20);
    assert.equal(all.reduce((sum, part) => sum + part.issues_counted, 0), 45);
  });

  it("finishes one Issue past the bytes' budget, so that a part gets on", async () => {
    const large = () => comment(`<!-- nibfin:shape -->${"x".repeat(60_000)}`);
    const session = await started({
      issues: [1, 2].map((number) => issue(number,
        [...Array.from({ length: 12 }, large), comment(usage(number))])),
    });
    const all = await parts(session);
    assert.deepEqual(all.map((part) => part.issues_counted), [1, 1]);
  });

  it("stops before the subrequests run out", async () => {
    const chatter = () => Array.from({ length: 100 }, () =>
      comment("Hello", { author: person, updated: "2026-12-01T00:00:00Z" }));
    const session = await started({
      issues: Array.from({ length: 60 }, (_, i) =>
        issue(i + 1, [...chatter(), comment(usage(1))])),
    });
    const all = await parts(session);
    assert.ok(all.length > 1);
    assert.equal(all.reduce((sum, part) => sum + part.issues_counted, 0), 60);
  });

  it("stops inside the comments of an Issue when no read is left", async () => {
    const many = (count: number) => Array.from({ length: count }, () =>
      comment("<!-- nibfin:shape -->"));
    const session = await started({
      issues: [issue(1, [comment(usage(1))]), issue(2, many(600))],
    });
    const found = await data(session, "usage_summary");
    assert.equal(found.issues_counted, 1);
    assert.equal(found.complete, false);
  });

  it("covers no time when its first Issue does not fit", async () => {
    const session = await started({
      issues: [issue(1, Array.from({ length: 600 }, () =>
        comment("<!-- nibfin:shape -->")))],
    });
    const found = await data(session, "usage_summary");
    assert.deepEqual([found.complete, found.covered], [false, undefined]);
    assert.ok(found.next_cursor);
  });

  it("does not let others' comments hold a request back", async () => {
    const others = Array.from({ length: 600 }, () =>
      comment("Hello", { author: person }));
    const session = await started({
      issues: [issue(1, [comment(usage(4)), ...others])],
    });
    const found = await data(session, "usage_summary");
    assert.equal(found.complete, true);
    assert.equal(found.total.tokens.output, 4);
  });

  it("leaves out a comment deleted since it was listed", async () => {
    const session = await started({
      issues: [issue(1, [comment(usage(1))])],
      instead: (query) => query.includes("nodes(ids:")
        ? { status: 200, body: { data: { nodes: [null] }, errors: [{
            type: "NOT_FOUND",
          }] } }
        : undefined,
    });
    assert.equal((await data(session, "usage_summary")).issues_counted, 0);
  });

  it("refuses a period it does not sum", async () => {
    const session = await started({ issues: [] });
    for (const [args, message] of [
      [{ since: "2026-12-05", until: "2026-12-12" }, /at most 7 days/],
      [{ since: "2026-11-01" }, /at most 7 days/],
      [{ since: "2026-12-12", until: "2026-12-11" }, /before/],
      [{ since: "2026-02-30" }, /not a date/],
      [{ since: "2026-13-01" }, /not a date/],
      [{ until: "2026-12-12T25:00:00Z" }, /not a date/],
    ] as const) {
      const text = await refusal(session, "usage_summary", args);
      assert.match(text, /^INVALID_ARGUMENT/);
      assert.match(text, message);
    }
    const answer = await answerOf(session, "usage_summary", { repo, since: "lately" });
    assert.match(JSON.stringify(await answer.json()), /Invalid argument: since/);
    const found = await data(session, "usage_summary",
      { since: "2026-12-11T08:00:00+08:00", until: "2026-12-12T00:00:00.5Z" });
    assert.equal(found.since, "2026-12-11T00:00:00.000Z");
  });

  it("refuses a cursor that is not its own", async () => {
    const session = await started({ issues: [] });
    const sealed = (data: object) =>
      Buffer.from(JSON.stringify(data)).toString("base64url");
    const good = {
      v: 1, repo, since: "2026-12-07T00:00:00Z", until: "2026-12-08T00:00:00Z",
      after: null, created: null, number: 0,
    };
    assert.equal(
      (await data(session, "usage_summary", { cursor: sealed(good) })).complete, true);
    for (const cursor of [
      "!",
      "a".repeat(1100),
      sealed([]).slice(1),
      Buffer.from("7").toString("base64url"),
      sealed({ ...good, v: 2 }),
      sealed({ ...good, repo: "acme/other" }),
      sealed({ ...good, repo: 1 }),
      sealed({ ...good, after: "\"" }),
      sealed({ ...good, since: 1 }),
      sealed({ ...good, until: "soon" }),
      sealed({ ...good, created: 1 }),
      sealed({ ...good, number: "1" }),
      sealed({ ...good, until: "2026-12-06T00:00:00Z" }),
      sealed({ ...good, until: "2026-12-20T00:00:00Z" }),
    ]) {
      assert.match(await refusal(session, "usage_summary", { cursor }),
        /^CURSOR_INVALID/, cursor);
    }
  });

  it("answers a repository the user cannot see as not found", async () => {
    const session = await started({ issues: [], hidden: true });
    assert.match(await refusal(session, "usage_summary"), /^NOT_FOUND/);
  });

  it("says when GitHub cannot be read", async () => {
    for (const reply of [
      { status: 502 }, { status: 200, body: { data: { repository: {} } } },
    ]) {
      const session = await started({ issues: [], instead: () => reply });
      assert.match(await refusal(session, "usage_summary"), /^GITHUB_UNAVAILABLE/);
    }
    const session = await started({
      issues: [issue(1, [comment(usage(1))])],
      instead: (query) => query.includes("nodes(ids:")
        ? { status: 200, body: { data: {} } }
        : undefined,
    });
    assert.match(await refusal(session, "usage_summary"), /^GITHUB_UNAVAILABLE/);
  });

  it("refreshes a refused user token and signs out when that fails too", async () => {
    const session = await started({ issues: [] }, {
      "GET /users/nibfin%5Bbot%5D": { status: 401 },
    });
    const answer = await answerOf(session, "usage_summary", { repo });
    assert.equal(answer.status, 401);
    const used = session.made.filter(({ path }) => path.startsWith("/users/"));
    assert.equal(used.at(-1)!.auth, "Bearer ghu_secret2");
  });

  it("ends a request that has no GitHub call left", async () => {
    // Refused after many reads, so the refreshed token has too few calls left.
    let asked = 0;
    const session = await started({
      issues: [issue(1, Array.from({ length: 600 }, () =>
        comment("<!-- nibfin:shape -->")))],
      instead: () => ++asked >= 37 ? { status: 401 } : undefined,
    }, { "GET /app": slowApp });
    assert.match(await refusal(session, "usage_summary"), /^TRY_AGAIN/);
  });

  it("goes on later when an Issue's comment pages do not fit", async () => {
    const chatter = Array.from({ length: 5000 }, () =>
      comment("Hello", { author: person }));
    const session = await started({
      issues: [issue(1, [comment(usage(1))]), issue(2, chatter)],
    });
    const found = await data(session, "usage_summary");
    assert.equal(found.complete, false);
    assert.equal(found.issues_counted, 1);
  });
});

interface One {
  issue: object;
  usage: null | { comment_url: string; total: { tokens: Record<string, number> } };
  delivered: null | { comment_url: string; text: string | null };
  skipped: Summary["skipped"];
  complete: boolean;
  next_cursor?: string;
}

describe("issue_usage", () => {
  const sections = closing.slice(
    closing.indexOf("### Pull requests"), closing.indexOf("### Token usage")).trimEnd();

  it("gives one Issue's usage and what its closing comment says", async () => {
    const own = comment(usage1099);
    const done = comment(closing);
    const forged = comment(usage(1), { author: person });
    const session = await started({
      issues: [issue(1099, [forged, own, comment("<!-- nibfin:shape -->"), done,
        comment("Nice", { author: person })], { labels: ["delivered"] })],
    });
    const found = await data<One>(session, "issue_usage", { issue: 1099 });
    assert.deepEqual(found.issue,
      { number: 1099, title: "Issue 1099", url: urlOf(1099), state: "OPEN" });
    assert.equal(found.usage!.comment_url, `${urlOf(1099)}#${own.id}`);
    assert.deepEqual(found.delivered,
      { comment_url: `${urlOf(1099)}#${done.id}`, text: sections });
    assert.equal(found.skipped.other_author.count, 1);
    assert.equal(found.complete, true);
  });

  it("takes the sections of a traditional closing comment too", async () => {
    const traditional = closing.replace("### Token usage",
      "### CI of each merged head\n\n- ok\n\n### CD\n\n- ok\n\n### Token usage");
    const bare = "<!-- nibfin:delivered -->\nDelivered by hand";
    const session = await started({
      issues: [
        issue(1, [comment(traditional.replaceAll("\n", "\r\n"))],
          { labels: ["delivered"] }),
        issue(2, [comment(bare)], { labels: ["delivered"] }),
        issue(3, [comment(sections.replace("### Delivered", "").replace(
          "### Pull requests", "<!-- nibfin:delivered -->\n### Pull requests"))],
        { labels: ["delivered"] }),
        issue(4, [comment(`<!-- nibfin:delivered -->\n${sections}`)],
          { labels: ["delivered"] }),
      ],
    });
    const text = async (number: number) =>
      (await data<One>(session, "issue_usage", { issue: number })).delivered!.text;
    assert.equal(await text(1), sections);
    assert.equal(await text(2), null);
    assert.equal(await text(3), null);
    assert.equal(await text(4), sections);
  });

  it("answers null without a usage comment or a delivered label", async () => {
    const session = await started({
      issues: [
        issue(1, [comment(closing)]),
        issue(2, [comment("<!-- nibfin:usage -->\nedited")]),
      ],
    });
    const none = await data<One>(session, "issue_usage", { issue: 1 });
    assert.deepEqual([none.usage, none.delivered], [null, null]);
    const unreadable = await data<One>(session, "issue_usage", { issue: 2 });
    assert.equal(unreadable.usage, null);
    assert.equal(unreadable.skipped.unreadable.count, 1);
  });

  it("goes on from a cursor when the comments do not fit", async () => {
    const chatter = Array.from({ length: 1000 }, () =>
      comment("Hello", { author: person }));
    const session = await started({
      issues: [issue(1, [comment(usage(6)), ...chatter,
        comment(usage(100)), comment(closing)], { labels: ["delivered"] })],
    }, { "GET /app": slowApp });
    const found: One[] = [];
    let cursor: string | undefined;
    do {
      const before = session.made.length;
      const part = await data<One>(session, "issue_usage", { issue: 1, cursor });
      assert.ok(session.made.length - before < 50);
      found.push(part);
      cursor = part.next_cursor;
      assert.ok(found.length < 10);
    } while (cursor !== undefined);
    assert.ok(found.length > 1);
    assert.equal(found[0].complete, false);
    assert.equal(found[0].usage!.total.tokens.output, 6);
    // What an earlier part found is not looked for again.
    assert.deepEqual(found.slice(1).map((part) => part.usage), found.slice(1).map(
      () => null));
    assert.equal(found.filter((part) => part.delivered !== null).length, 1);
  });

  it("reads on for others' marked comments once it has what it looks for", async () => {
    const others = Array.from({ length: 30 }, () =>
      comment(usage(1), { author: person }));
    const session = await started({
      issues: [issue(1, [comment(usage(3)), ...others])],
    });
    const found = await data<One>(session, "issue_usage", { issue: 1 });
    assert.equal(found.usage!.total.tokens.output, 3);
    assert.equal(found.skipped.other_author.count, 30);
  });

  it("stops at the bytes' budget between pages of comments", async () => {
    const large = Array.from({ length: 150 }, () =>
      comment("x".repeat(3000), { author: person }));
    const session = await started({ issues: [issue(1, large)] });
    const first = await data<One>(session, "issue_usage", { issue: 1 });
    assert.equal(first.complete, false);
    const rest = await data<One>(session, "issue_usage",
      { issue: 1, cursor: first.next_cursor });
    assert.equal(rest.complete, true);
  });

  it("refuses an unknown Issue, repository or cursor", async () => {
    const session = await started({ issues: [] });
    assert.match(await refusal(session, "issue_usage", { issue: 9 }), /^NOT_FOUND/);
    const sealed = (data: object) =>
      Buffer.from(JSON.stringify(data)).toString("base64url");
    const good = { v: 1, repo, issue: 9, after: "m100", usage: true, delivered: false };
    for (const over of [{ issue: 8 }, { usage: 1 }, { delivered: null }]) {
      const cursor = sealed({ ...good, ...over });
      assert.match(await refusal(session, "issue_usage", { issue: 9, cursor }),
        /^CURSOR_INVALID/);
    }
    const hidden = await started({ issues: [], hidden: true });
    assert.match(await refusal(hidden, "issue_usage", { issue: 9 }), /^NOT_FOUND/);
  });
});

describe("the descriptions", () => {
  it("tell the model what to suggest and what cannot be read", async () => {
    const session = await started({ issues: [] });
    const answer = await rpc(session.h, session.access, call("tools/list"));
    const { result } = await answer.json() as { result: { tools: Array<{
      name: string;
      title: string;
      description: string;
      annotations: object;
    }>; }; };
    const found = result.tools.filter(({ name }) => name.endsWith("_usage") ||
      name === "usage_summary");
    assert.equal(found.length, 2);
    for (const { title, description, annotations } of found) {
      assert.deepEqual(annotations, { readOnlyHint: true, title });
      for (const said of [
        /never money/,
        /only Nibfin's existing settings and the documented practice/,
        /`\.nibfin\/settings\.json` \(`models`\)/,
        /station's `NIBFIN_MODEL`/,
        /`docs_search`/,
        /user's step: `\.nibfin\/settings\.json` is a protected path/,
        /maintenance route/,
        /own Claude Code with the Nibfin MCP plugin installed/,
        /Say to it, as written: "Open a maintenance pull request in <owner>\/<repo>/,
        /maintenance pull request that you review and merge/,
        /nibfin-host restart/,
        /subscription quota left, pauses inside a Job or per-model token counts/,
        /do not estimate/,
        /a role skill's `extend` file \(`skills` in .*`deliver` or `accept`\)/,
        /same kind of fix repeats over several Issues and retries are high/,
        /into their own `extend` file or Proposal/,
        /changed by the user through the maintenance route like the rest of/,
        /Nibfin does not write lessons back into a Proposal or skill by itself/,
      ]) {
        assert.match(description, said);
      }
    }
  });
});
