// The delivered trend tool, run through the MCP endpoint over a fake GitHub search,
// installation listings and installation objects.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import "./fake-cloudflare.test.ts";
import { call, harness, rpc, signedIn } from "./fake-mcp.test.ts";

const { addDays, dateOf, startOf, zoneOf } = await import("./zoned-days.ts");

let logMock: ReturnType<typeof mock.method>;
beforeEach(() => {
  logMock = mock.method(console, "log", () => {});
});
afterEach(() => logMock.mock.restore());

/** The harness clock; the default period ends here. */
const now = Date.parse("2026-12-13T12:00:00Z");

interface Installation {
  id: number;
  login: string;
  type?: string;
  repos: string[];
  /** What its listing says it holds, when more than it lists. */
  total?: number;
}

const ann: Installation = { id: 42, login: "ann", repos: ["ann/app", "ann/web"] };
const acme: Installation = {
  id: 7, login: "acme", type: "Organization", repos: ["acme/api"],
};

let serial = 0;
/** A search item: a delivered Issue of `repo` closed at `closed`. */
function issue(repo: string, closed: string, over: object = {}) {
  serial += 1;
  return {
    id: serial,
    closed_at: closed,
    repository_url: `https://api.github.com/repos/${repo}`,
    labels: [{ name: "scope" }, { name: "delivered" }],
    ...over,
  };
}

const found = (items: object[], over: object = {}) =>
  ({ total_count: items.length, incomplete_results: false, items, ...over });

interface World {
  installations?: Installation[];
  /** What the search answers for a page of a query. */
  search?: (q: string, page: number) => object;
  projects?: object[];
  /** An answer given instead of a GitHub read. */
  instead?: (url: URL) => Response | undefined;
}

const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status });

async function world(given: World = {}) {
  const { installations = [ann], search = () => found([]) } = given;
  const asked: URL[] = [];
  const queries: string[] = [];
  const h = harness({}, Object.fromEntries(installations.map(({ id }) =>
    [id, () => Promise.resolve(reply({ projects: given.projects ?? [] }))])));
  h.deps.clock.now = now;
  const { access } = await signedIn(h);
  const before = h.deps.fetch;
  h.deps.fetch = ((input: string, init?: RequestInit) => {
    const url = new URL(input);
    const listing = /^\/user\/installations\/(\d+)\/repositories$/.exec(url.pathname);
    const page = Number(url.searchParams.get("page") ?? 1);
    const github = url.pathname === "/user" || url.pathname === "/search/issues" ||
      url.pathname === "/user/installations" || listing !== null;
    if (!github) {
      return before(input, init);
    }
    asked.push(url);
    const other = given.instead?.(url);
    if (other !== undefined) {
      return Promise.resolve(other);
    }
    if (url.pathname === "/user") {
      return before(input, init);
    }
    if (url.pathname === "/search/issues") {
      const q = url.searchParams.get("q")!;
      queries.push(q);
      return Promise.resolve(reply(search(q, page)));
    }
    if (listing !== null) {
      const { id, repos, total = repos.length } =
        installations.find((item) => item.id === Number(listing[1]))!;
      return Promise.resolve(reply({
        total_count: total,
        // A listing longer than what is named is padded to fill its pages.
        repositories: total > repos.length
          ? Array.from({ length: 100 }, (_, i) =>
              ({ id: i + 9000, full_name: `x/r${page}-${i}` }))
          : repos.map((fullName, i) => ({ id: id * 100 + i, full_name: fullName })),
      }));
    }
    return Promise.resolve(reply({
      installations: installations.slice((page - 1) * 100, page * 100)
        .map(({ id, login, type = "User" }) => ({ id, account: { login, type } })),
    }));
  }) as typeof fetch;
  const run = (args: object = {}) => rpc(h, access, call(
    "tools/call", { name: "view_delivered", arguments: args }));
  return { h, run, asked, queries };
}

interface Day {
  date: string;
  total: number;
  repos: { repo: string; count: number }[];
  complete: boolean;
  incomplete?: { code: string }[];
}

interface Data {
  from: string;
  to: string;
  time_zone: string;
  scope: object;
  total: number;
  repos: { repo: string; total: number }[];
  days: Day[];
  complete: boolean;
}

interface Result {
  content: { text: string }[];
  structuredContent: Data & { code?: string; message?: string };
  isError?: boolean;
}

async function answered(w: Awaited<ReturnType<typeof world>>, args: object = {}) {
  const answer = await (await w.run(args)).json() as { result: Result };
  return answer.result;
}

async function data(given: World, args: object = {}) {
  const result = await answered(await world(given), args);
  assert.equal(result.isError, undefined, result.content[0].text);
  return result.structuredContent;
}

const refused = async (args: object, given: World = {}) =>
  (await answered(await world(given), args)).structuredContent.code;

/** The codes of an incomplete answer, checking that every day carries them. */
function codes(answer: Data): string[] {
  const [first, ...rest] = answer.days.map((day) => {
    assert.equal(day.complete, false);
    return day.incomplete!.map(({ code }) => code);
  });
  rest.forEach((other) => assert.deepEqual(other, first));
  assert.equal(answer.complete, false);
  return first;
}

describe("days in a time zone", () => {
  it("names the zone and refuses an unknown one", () => {
    assert.equal(zoneOf(), "UTC");
    assert.equal(zoneOf("asia/taipei"), "Asia/Taipei");
    assert.throws(() => zoneOf("Mars/Base"), { code: "INVALID_ARGUMENT" });
  });

  it("starts a date at its first instant, whatever the clocks do", () => {
    const at = (date: string, zone: string) =>
      new Date(startOf(date, zone)).toISOString();
    assert.equal(at("2026-12-13", "Asia/Taipei"), "2026-12-12T16:00:00.000Z");
    // Midnight is skipped: the date starts when the clocks show 01:00.
    assert.equal(at("2026-09-06", "America/Santiago"), "2026-09-06T04:00:00.000Z");
    // The day before lasts an hour longer, and midnight comes after it.
    assert.equal(at("2026-04-05", "America/Santiago"), "2026-04-05T04:00:00.000Z");
    // Midnight comes twice: the first one.
    assert.equal(at("2026-11-01", "America/Havana"), "2026-11-01T04:00:00.000Z");
    assert.equal(dateOf(Date.parse("2026-12-12T16:00:00Z"), "Asia/Taipei"),
      "2026-12-13");
    assert.equal(addDays("2026-03-01", -1), "2026-02-28");
  });
});

describe("view_delivered", () => {
  it("takes labels of any value and answers as without it", async () => {
    const given: World = { installations: [ann] };
    const without = await data(given);
    for (const labels of [{ "header.refresh": "x" }, { a: 1, b: null }, "text", [1]]) {
      assert.deepEqual(await data(given, { labels }), without);
    }
  });

  it("answers the last 7 days in UTC by default", async () => {
    const answer = await data({});
    assert.equal(answer.time_zone, "UTC");
    assert.equal(answer.from, "2026-12-07T00:00:00.000Z");
    assert.equal(answer.to, "2026-12-13T12:00:00.000Z");
    assert.deepEqual(answer.days.map((day) => day.date),
      ["07", "08", "09", "10", "11", "12", "13"].map((day) => `2026-12-${day}`));
    assert.deepEqual([answer.total, answer.complete, answer.scope], [0, true, {}]);
  });

  it("takes up to 14 calendar days and no more", async () => {
    const answer = await data({}, { from: "2026-11-30", to: "2026-12-13" });
    assert.equal(answer.days.length, 14);
    assert.equal(answer.to, "2026-12-13T23:59:59.999Z");
    assert.equal(await refused({ from: "2026-11-29", to: "2026-12-13" }),
      "INVALID_ARGUMENT");
  });

  it("refuses arguments outside the rules", async () => {
    for (const args of [
      { from: "2026-12-14" },
      { from: "2026-02-30" },
      { to: "2026-12-13T10:00:00" },
      { to: "yesterday" },
      { time_zone: "Mars/Base" },
      { project: "p1", repo: "ann/app" },
      { org: "acme", repo: "ann/app" },
    ]) {
      assert.equal(await refused(args), "INVALID_ARGUMENT", JSON.stringify(args));
    }
  });

  it("cuts days in the zone and counts a partial day's covered time", async () => {
    const items = [
      issue("ann/app", "2026-12-11T01:59:59Z"), // before `from`
      issue("ann/app", "2026-12-11T02:00:00Z"),
      issue("ann/app", "2026-12-11T15:59:59Z"),
      issue("ann/web", "2026-12-11T16:00:00Z"),
      issue("ann/app", "2026-12-12T20:00:00Z"),
      issue("ann/app", "2026-12-12T20:00:01Z"), // after `to`
    ];
    const w = await world({ search: () => found(items) });
    const result = await answered(w, {
      from: "2026-12-11T10:00:00+08:00",
      to: "2026-12-13T04:00:00+08:00",
      time_zone: "Asia/Taipei",
    });
    const answer = result.structuredContent;
    assert.deepEqual(answer.days.map((day) => [day.date, day.total, day.repos]), [
      ["2026-12-11", 2, [{ repo: "ann/app", count: 2 }]],
      ["2026-12-12", 1, [{ repo: "ann/web", count: 1 }]],
      ["2026-12-13", 1, [{ repo: "ann/app", count: 1 }]],
    ]);
    assert.equal(answer.total, 4);
    assert.deepEqual(answer.repos,
      [{ repo: "ann/app", total: 3 }, { repo: "ann/web", total: 1 }]);
    assert.deepEqual(w.queries, ["is:issue is:closed label:delivered " +
      "closed:2026-12-11T01:59:59Z..2026-12-12T20:00:01Z user:ann"]);
    assert.equal(result.content[0].text, [
      "Delivered from 2026-12-11T02:00:00.000Z to 2026-12-12T20:00:00.000Z " +
        "(Asia/Taipei): 4.",
      "2026-12-11: 2 (ann/app 2)",
      "2026-12-12: 1 (ann/web 1)",
      "2026-12-13: 1 (ann/app 1)",
      "By repository: ann/app 3, ann/web 1.",
    ].join("\n"));
    assert.deepEqual(JSON.parse(result.content[1].text), answer);
  });

  it("counts only delivered Issues of repositories in scope, each once", async () => {
    const at = "2026-12-12T00:00:00Z";
    const one = issue("Ann/App", at);
    const items = [
      one,
      one,
      issue("ann/hidden", at),
      issue("ann/app", at, { pull_request: {} }),
      issue("ann/app", at, { labels: [{ name: "scope" }] }),
      issue("ann/app", at, { labels: undefined }),
      issue("ann/app", "", {}),
      issue("ann/app", at, { repository_url: 5 }),
    ];
    const answer = await data({ search: () => found(items) });
    assert.deepEqual(answer.repos, [{ repo: "ann/app", total: 1 }]);
  });

  it("searches every installation, or the one of `org`", async () => {
    const search = (q: string) => found(
      [issue(q.endsWith("org:acme") ? "acme/api" : "ann/app", "2026-12-12T00:00:00Z")]);
    const empty = { id: 90, login: "idle", repos: [] };
    const all = await world({ installations: [ann, acme, empty], search });
    const answer = (await answered(all)).structuredContent;
    assert.equal(answer.total, 2);
    assert.deepEqual(all.queries.map((q) => q.split(" ").at(-1)),
      ["org:acme", "user:ann"]);
    const one = await data({ installations: [ann, acme], search }, { org: "ACME" });
    assert.deepEqual([one.total, one.scope], [1, { org: "acme" }]);
    assert.equal(await refused({ org: "other" }), "NOT_INSTALLED");
  });

  it("pages one search over the whole period", async () => {
    const page = (n: number) => Array.from(
      { length: n }, () => issue("ann/app", "2026-12-12T00:00:00Z"));
    const w = await world({
      search: (_q, at) => found(page(at === 1 ? 100 : 5), { total_count: 105 }),
    });
    assert.equal((await answered(w)).structuredContent.total, 105);
    assert.equal(w.queries.length, 2);
    const exact = await world({
      search: () => found(page(100), { total_count: 100 }),
    });
    assert.equal((await answered(exact)).structuredContent.complete, true);
    assert.equal(exact.queries.length, 1);
  });

  it("narrows to a project's repositories that the user can see", async () => {
    const at = "2026-12-12T00:00:00Z";
    const projects = [{
      id: "p1",
      name: "P",
      repos: [{ id: 4201, name: "ann/old-name" }, { id: 1, name: "ann/gone" }],
    }];
    const given = {
      projects,
      search: () => found([issue("ann/app", at), issue("ann/web", at)]),
    };
    const answer = await data(given, { project: "p1" });
    assert.deepEqual(answer.repos, [{ repo: "ann/web", total: 1 }]);
    assert.deepEqual(answer.scope, { org: "ann", project: "p1" });
    assert.equal(answer.complete, true);
    assert.equal(await refused({ project: "p2" }, given), "PROJECT_UNKNOWN");
  });

  it("names the account it looked on for an unknown project", async () => {
    const w = await world({ installations: [ann, acme] });
    for (const [args, login] of [[{}, "ann"], [{ org: "acme" }, "acme"]] as const) {
      const answer = await answered(w, { project: "p2", ...args });
      assert.equal(answer.structuredContent.code, "PROJECT_UNKNOWN");
      assert.match(answer.structuredContent.message!,
        new RegExp(`on the account ${login}, .*needs that account as \`org\``));
    }
  });

  it("narrows to one repository", async () => {
    const at = "2026-12-12T00:00:00Z";
    const w = await world({
      installations: [acme],
      search: () => found([issue("acme/api", at)]),
    });
    const answer = (await answered(w, { repo: "Acme/API" })).structuredContent;
    assert.deepEqual([answer.total, answer.scope],
      [1, { org: "acme", repo: "acme/api" }]);
    assert.ok(w.queries[0].endsWith(" repo:acme/api"));
    const inside = { installations: [acme] };
    assert.equal(await refused({ repo: "acme/secret" }, inside), "NOT_FOUND");
    assert.equal(await refused({ repo: "other/app" }, inside), "NOT_INSTALLED");
  });

  it("marks a listing the page cap cut", async () => {
    const long = { ...ann, total: 900 };
    const byRepo = await world({ installations: [long] });
    const repo = (await answered(byRepo, { repo: "ann/app" })).structuredContent;
    assert.deepEqual(codes(repo), ["LISTING_CAPPED"]);
    assert.deepEqual(repo.scope, { org: "ann", repo: "ann/app" });
    assert.equal(byRepo.queries.length, 0);
    assert.deepEqual(codes(await data({ installations: [long] })), ["LISTING_CAPPED"]);
    const projects = [{ id: "p1", name: "P", repos: [{ id: 1, name: "ann/app" }] }];
    const project = await data({ installations: [long], projects }, { project: "p1" });
    assert.deepEqual(codes(project), ["LISTING_CAPPED"]);
    const many = Array.from({ length: 300 }, (_, i) =>
      ({ id: i + 1, login: `o${i}`, repos: [] }));
    // As many installations as the pages hold, too many to list them all.
    assert.deepEqual(codes(await data({ installations: many })),
      ["LISTING_CAPPED", "SUBREQUESTS_LIMITED"]);
  });

  it("marks what a search could not answer, and keeps what it read", async () => {
    const items = () => [issue("ann/app", "2026-12-12T00:00:00Z")];
    const timedOut = await data(
      { search: () => found(items(), { incomplete_results: true }) });
    assert.deepEqual([codes(timedOut), timedOut.total], [["SEARCH_INCOMPLETE"], 1]);
    const tooMany = await data(
      { search: () => found(items(), { total_count: 1001 }) });
    assert.deepEqual([codes(tooMany), tooMany.total], [["SEARCH_CAPPED"], 1]);
    const bad = await data({ search: () => ({}) });
    assert.deepEqual(codes(bad), ["GITHUB_UNAVAILABLE"]);
  });

  it("stops at a rate limit, keeping the pages read", async () => {
    const page = Array.from(
      { length: 100 }, () => issue("acme/api", "2026-12-12T00:00:00Z"));
    const w = await world({
      installations: [acme, ann],
      search: () => found(page, { total_count: 200 }),
      instead: (url) => url.searchParams.get("page") === "2" &&
          url.pathname === "/search/issues"
        ? reply({ message: "API rate limit exceeded for user ID 1." }, 403)
        : undefined,
    });
    const result = await answered(w);
    const answer = result.structuredContent;
    assert.deepEqual([codes(answer), answer.total], [["RATE_LIMITED"], 100]);
    assert.match(result.content[0].text, /: 100, incomplete\./);
    assert.match(result.content[0].text, /2026-12-13: 0; incomplete: RATE_LIMITED/);
    // The other installation is not asked.
    assert.ok(!w.asked.some((url) => url.pathname.includes("/42/")));
  });

  it("goes on past another failure of one installation", async () => {
    const w = await world({
      installations: [acme, ann],
      search: () => found([issue("ann/app", "2026-12-12T00:00:00Z")]),
      instead: (url) => url.searchParams.get("q")?.endsWith("org:acme") === true
        ? reply({ message: "Validation Failed" }, 422)
        : undefined,
    });
    const answer = (await answered(w)).structuredContent;
    assert.deepEqual([codes(answer), answer.total], [["GITHUB_UNAVAILABLE"], 1]);
    const listing = await data({
      installations: [acme, ann],
      instead: (url) => url.pathname.includes("/42/") ? reply({}) : undefined,
    });
    assert.deepEqual(codes(listing), ["GITHUB_UNAVAILABLE"]);
  });

  it("refuses when the first listing cannot be read", async () => {
    const instead = (url: URL) =>
      url.pathname.endsWith("/repositories") ? reply({}, 500) : undefined;
    assert.equal(await refused({}, { instead }), "GITHUB_UNAVAILABLE");
  });

  it("answers 401 for a refused token, not a part", async () => {
    const w = await world({
      instead: (url) => url.pathname === "/search/issues" ? reply({}, 401) : undefined,
    });
    assert.equal((await w.run()).status, 401);
  });

  /** Fails each read `times` times before the fake answers it. */
  function flaky(times: (url: URL) => number) {
    const failed = new Map<string, number>();
    return (url: URL) => {
      const seen = failed.get(url.href) ?? 0;
      failed.set(url.href, seen + 1);
      return seen < times(url) ? reply({}, 500) : undefined;
    };
  }
  const full = () => found(
    Array.from({ length: 100 }, () => issue("acme/api", "2026-12-12T00:00:00Z")),
    { total_count: 1000 });

  it("stops at the last subrequest, keeping what it read", async () => {
    const w = await world({
      installations: [acme, ann],
      search: full,
      instead: flaky((url) => url.pathname === "/search/issues" ? 3 : 0),
    });
    const answer = (await answered(w)).structuredContent;
    assert.deepEqual(codes(answer), ["SUBREQUESTS_LIMITED"]);
    assert.ok(answer.total >= 1000);
  });

  it("does not list a later installation without a subrequest left", async () => {
    const w = await world({
      installations: [acme, ann],
      search: full,
      instead: flaky(() => 3),
    });
    const answer = (await answered(w)).structuredContent;
    assert.deepEqual(codes(answer), ["SUBREQUESTS_LIMITED"]);
    assert.ok(!w.asked.some((url) => url.pathname.includes("/42/")));
  });

  /**
   * A run whose search, on its tenth page, finds the token refused, so the tool runs
   * again with a refreshed one and few subrequests left; `again` answers the reads of
   * that second run.
   */
  async function late(again: (url: URL) => Response | undefined) {
    let second = false;
    const first = flaky((url) => url.pathname === "/search/issues" ? 3 : 0);
    const w = await world({
      installations: [acme],
      search: full,
      instead: (url) => {
        if (second) {
          return again(url);
        }
        const failing = first(url);
        if (failing === undefined && url.searchParams.get("page") === "10") {
          second = url.pathname === "/search/issues";
          return reply({}, 401);
        }
        return failing;
      },
    });
    return (await answered(w)).structuredContent.code;
  }

  it("asks to call again when nothing can be read any more", async () => {
    const failOnce = flaky(() => 1);
    assert.equal(await late(failOnce), "TRY_AGAIN");
    const many = Array.from({ length: 100 }, (_, i) =>
      ({ id: i + 1, account: { login: `o${i}`, type: "User" } }));
    const pages = flaky((url) => url.searchParams.get("page") === "1" ? 0 : 3);
    assert.equal(await late((url) => pages(url) ?? reply({ installations: many })),
      "TRY_AGAIN");
  });
});
