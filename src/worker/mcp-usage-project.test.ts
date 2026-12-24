// `usage_summary` over a whole project, run through the MCP endpoint over a fake GitHub
// with several repositories and a fake installation object that holds the project.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import "./fake-cloudflare.test.ts";
import { call, harness, rpc, signedIn } from "./fake-mcp.test.ts";

let logMock: ReturnType<typeof mock.method>;
beforeEach(() => {
  logMock = mock.method(console, "log", () => {});
});
afterEach(() => logMock.mock.restore());

const bot = 367379611;
const person = 100;
const now = Date.parse("2026-12-13T12:00:00Z");
const written = "2026-12-10T00:00:00.000Z";

interface Usage {
  output: number;
  retry?: number;
  stage?: string;
  model?: string;
}

/** A usage comment of one run; `padding` makes its body as long as asked. */
function usage({ output, retry = 0, stage = "deliver", model = "m1" }: Usage,
  padding = 0): string {
  const record = [{
    job: "j1", stage, role: "writer", runs: 1, total: { output },
    retries: retry === 0 ? 0 : 1, retry: retry === 0 ? {} : { output: retry },
    used: [{ provider: "claude", model }], partial: false, keys: ["s:1"],
  }];
  const encoded = Buffer.from(JSON.stringify(record)).toString("base64url");
  return `<!-- nibfin:usage -->\n${"x".repeat(padding)}\n<!-- usage-data:${encoded} -->`;
}

interface FakeIssue {
  number: number;
  title?: string;
  body: string;
  author?: number;
  /** Large comments of Nibfin's written before the usage comment, without its marker. */
  earlier?: number;
}

const issue = (number: number, spec: Usage, over: Partial<FakeIssue> = {}) =>
  ({ number, body: usage(spec), ...over });

/** `count` Issues whose usage comments are large enough to fill several parts. */
const large = (count: number, spec: (number: number) => Usage) =>
  Array.from({ length: count }, (_, i) =>
    ({ number: i + 1, body: usage(spec(i + 1), 40_000) }));

interface FakeRepo {
  id: number;
  name: string;
  issues: FakeIssue[];
  /** How its reads answer instead of its Issues. */
  fail?: "gone" | "down";
}

const repoOf = (id: number, name: string, issues: FakeIssue[] = []): FakeRepo =>
  ({ id, name: `ann/${name}`, issues });

interface World {
  repos: FakeRepo[];
  /** The repositories the project holds; all of `repos` without it. */
  members?: number[];
  /** The repositories the user's list holds; all of `repos` without it. */
  listed?: number[];
  /** What the listing says it holds, when more than it lists. */
  total?: number;
  /** An answer given instead of a GitHub read. */
  instead?: (path: string, query: string) => Response | undefined;
}

const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status });

const numberOf = (id: string) => Number(id.split("-")[1]);

function graphql(
  world: World,
  query: string,
  variables: { name: string; after: string | null; ids: string[] },
): Response {
  if (query.includes("nodes(ids:")) {
    return reply({ data: { nodes: variables.ids.map((id) => {
      const repo = world.repos.find((one) => one.id === Number(id.split("-")[0]))!;
      const found = repo.issues.find(({ number }) => number === numberOf(id))!;
      return {
        id,
        url: `https://github.com/${repo.name}/issues/${found.number}#c`,
        updatedAt: written,
        body: id.split("-").length > 2
          ? `<!-- nibfin:shape -->${"x".repeat(60_000)}`
          : found.body,
      };
    }) } });
  }
  const repo = world.repos.find(({ name }) => name === `ann/${variables.name}`)!;
  if (repo.fail === "down") {
    return reply({}, 502);
  }
  if (repo.fail === "gone") {
    return reply({ data: { repository: null }, errors: [{ type: "NOT_FOUND" }] });
  }
  const at = variables.after === null ? 0 : Number(variables.after.slice(1));
  return reply({ data: { repository: { issues: {
    pageInfo: { hasNextPage: at + 50 < repo.issues.length, endCursor: `c${at + 50}` },
    nodes: repo.issues.slice(at, at + 50).map((found) => ({
      number: found.number,
      title: found.title ?? `Issue ${found.number}`,
      url: `https://github.com/${repo.name}/issues/${found.number}`,
      createdAt: new Date(Date.parse("2026-12-01T00:00:00Z") + found.number * 1000)
        .toISOString(),
      comments: {
        pageInfo: { hasNextPage: false, endCursor: "m" },
        nodes: [
          ...Array.from({ length: found.earlier ?? 0 }, (_, i) =>
            `${repo.id}-${found.number}-${i}`),
          `${repo.id}-${found.number}`,
        ].map((id, i) => ({
          id,
          fullDatabaseId: String(i),
          createdAt: written,
          updatedAt: written,
          author: { databaseId: found.author ?? bot },
        })),
      },
    })),
  } } } });
}

interface Made {
  path: string;
  query: string;
  ids: string[];
  name?: string;
}

async function started(world: World) {
  const h = harness({
    "GET /app": { status: 200, body: { slug: "nibfin" } },
    "GET /users/nibfin%5Bbot%5D": {
      status: 200, body: { id: bot, login: "nibfin[bot]" },
    },
  }, {
    42: () => {
      const members = world.members ?? world.repos.map(({ id }) => id);
      return Promise.resolve(reply({ projects: [{
        id: "p1",
        repos: world.repos.filter(({ id }) => members.includes(id))
          .map(({ id, name }) => ({ id, name })),
      }] }));
    },
  });
  h.deps.clock.now = now;
  const { access } = await signedIn(h);
  const made: Made[] = [];
  const before = h.deps.fetch;
  h.deps.fetch = ((input: string, init?: RequestInit) => {
    const url = new URL(input);
    const sent = url.pathname === "/graphql"
      ? JSON.parse(init!.body as string) as
        { query: string; variables: Parameters<typeof graphql>[2] }
      : undefined;
    made.push({
      path: url.pathname,
      query: sent?.query ?? "",
      ids: sent?.variables.ids ?? [],
      name: sent?.variables.name,
    });
    const other = world.instead?.(url.pathname, sent?.query ?? "");
    if (other !== undefined) {
      return Promise.resolve(other);
    }
    if (sent !== undefined) {
      return Promise.resolve(graphql(world, sent.query, sent.variables));
    }
    if (url.pathname === "/user/installations/42/repositories") {
      const listed = world.repos
        .filter(({ id }) => world.listed?.includes(id) ?? true)
        .map(({ id, name }) => ({ id, full_name: name }));
      return Promise.resolve(reply(
        { total_count: world.total ?? listed.length, repositories: listed }));
    }
    return before(input, init);
  }) as typeof fetch;
  const send = (args: object) => rpc(h, access,
    call("tools/call", { name: "usage_summary", arguments: args }));
  const run = async (args: object) => {
    const answer = await send(args);
    const { result } = await answer.json() as { result: {
      content: Array<{ text: string }>;
      structuredContent: Record<string, unknown>;
      isError?: boolean;
    }; };
    return result;
  };
  return { run, send, made, world };
}

type Session = Awaited<ReturnType<typeof started>>;

interface Top {
  repo: string;
  number: number;
  title: string;
  url: string;
}

interface Answer {
  org: string;
  project: string;
  since: string;
  until: string;
  complete: boolean;
  next_cursor?: string;
  progress?: {
    repos: { finished: number; total: number };
    issues_counted: number;
    tokens: number;
  };
  issues_counted: number;
  rows: Array<{ stage: string; role: string; runs: number }>;
  stages: object[];
  total: { runs: number; tokens: { output: number }; retry_tokens: { output: number } };
  models: Array<{ model: string }>;
  top_tokens: Top[];
  top_retry_share: Top[];
  repos: Array<{ repo: string; issues_counted: number; tokens: number;
    retry_tokens: number; retry_share: number | null; }>;
  unread: Array<{ repo: string; code: string; message: string }>;
  skipped: Record<string, { count: number; urls: string[] }>;
}

async function ok(session: Session, args: object): Promise<Answer> {
  const result = await session.run(args);
  assert.ok(!result.isError, result.content[0].text);
  return result.structuredContent as unknown as Answer;
}

const refused = async (session: Session, args: object) => {
  const result = await session.run(args);
  assert.equal(result.isError, true);
  return result.content[0].text;
};

/** Every part of a project's summary; each request keeps within its limits. */
async function parts(session: Session, args: object = { project: "p1" }) {
  const all: Answer[] = [];
  let cursor: string | undefined;
  do {
    const before = session.made.length;
    const part = await ok(session, cursor === undefined ? args : { ...args, cursor });
    const made = session.made.slice(before);
    assert.ok(made.length < 50, "subrequests");
    assert.ok(made.filter(({ query }) => query.includes("filterBy")).length <= 4);
    assert.equal(made.filter(({ path }) => path === "/app").length, 1);
    assert.equal(made.filter(({ path }) => path.startsWith("/users/")).length, 1);
    all.push(part);
    cursor = part.next_cursor;
    assert.ok(all.length < 30, "no progress");
  } while (cursor !== undefined);
  return all;
}

const spec = (number: number): Usage => ({
  output: 1000 + (number * 7) % 13,
  retry: number % 3 === 0 ? number * 10 : 0,
  stage: number % 2 === 0 ? "deliver" : "shape",
  model: number % 4 === 0 ? "m2" : "m1",
});

const two = () => [
  repoOf(1, "app", large(30, spec)),
  repoOf(2, "web", large(12, (number) => spec(number + 5))),
];

const names = (list: Array<{ repo: string; number: number }>) =>
  list.map(({ repo, number }) => `${repo}#${number}`);

describe("usage_summary of a project", () => {
  it("adds its repositories up, in one part or in several", async () => {
    const small = (repos: FakeRepo[]) => repos.map((repo) => ({
      ...repo,
      issues: repo.issues.map((found) =>
        ({ ...found, body: found.body.replace(/x{40000}/, "") })),
    }));
    const inOne = await started({ repos: small(two()) });
    const [one, ...rest] = await parts(inOne);
    assert.equal(rest.length, 0);

    const session = await started({ repos: two() });
    const all = await parts(session);
    assert.ok(all.length > 2);
    for (const part of all.slice(0, -1)) {
      assert.equal(part.complete, false);
      assert.equal("rows" in part, false);
      assert.equal(part.progress!.repos.total, 2);
    }
    assert.deepEqual(all.at(-1), one);
    assert.deepEqual([one.org, one.project, one.complete], ["ann", "p1", true]);
    assert.deepEqual([one.since, one.until],
      ["2026-12-06T12:00:00.000Z", "2026-12-13T12:00:00.000Z"]);

    const byHand: Answer[] = [];
    for (const repo of ["ann/app", "ann/web"]) {
      byHand.push(await ok(inOne, { repo }));
    }
    const added = (pick: (answer: Answer) => number) =>
      byHand.reduce((sum, answer) => sum + pick(answer), 0);
    assert.equal(one.issues_counted, 42);
    assert.equal(one.issues_counted, added((answer) => answer.issues_counted));
    assert.equal(one.total.runs, added((answer) => answer.total.runs));
    assert.equal(one.total.tokens.output,
      added((answer) => answer.total.tokens.output));
    assert.equal(one.total.retry_tokens.output,
      added((answer) => answer.total.retry_tokens.output));
    for (const row of one.rows) {
      assert.equal(row.runs, added((answer) => answer.rows
        .find(({ stage }) => stage === row.stage)?.runs ?? 0));
    }
    assert.deepEqual(one.models.map(({ model }) => model).toSorted(), ["m1", "m2"]);
    assert.deepEqual(one.repos.map(({ repo, issues_counted: count, tokens }) =>
      [repo, count, tokens]), byHand.map((answer, i) =>
      [["ann/app", "ann/web"][i], answer.issues_counted, answer.total.tokens.output]));

    // The top lists over both: equals go by number, then by repository.
    const each = byHand.flatMap((_, i) => two()[i].issues.map(({ number }) => {
      const { output, retry = 0 } = spec(i === 0 ? number : number + 5);
      return { repo: ["ann/app", "ann/web"][i], number, output, retry };
    }));
    const best = (list: typeof each, by: (found: (typeof each)[number]) => number) =>
      list.toSorted((a, b) => by(b) - by(a) || a.number - b.number ||
        a.repo.localeCompare(b.repo)).slice(0, 5);
    assert.deepEqual(names(one.top_tokens), names(best(each, (found) => found.output)));
    assert.deepEqual(names(one.top_retry_share), names(best(
      each.filter((found) => found.retry > 0),
      (found) => Math.round(found.retry / found.output * 1000))));
    assert.equal(one.top_tokens[0].url,
      `https://github.com/${one.top_tokens[0].repo}/issues/` +
      `${one.top_tokens[0].number}`);
  });

  it("carries a Chinese title across parts and needs only the cursor", async () => {
    const repos = two();
    repos[0].issues[0] = { ...repos[0].issues[0], title: "加總整個專案的用量 🧮",
      body: usage({ output: 9999 }, 40_000) };
    const session = await started({ repos });
    let part = await ok(session, { project: "p1" });
    while (part.next_cursor !== undefined) {
      part = await ok(session, { cursor: part.next_cursor });
    }
    assert.equal(part.top_tokens[0].title, "加總整個專案的用量 🧮");
    assert.equal(part.issues_counted, 42);
  });

  it("holds one request's bytes' budget over all repositories", async () => {
    const padded = (count: number) => Array.from({ length: count }, (_, i) =>
      ({ number: i + 1, body: usage({ output: 1 }, 20_000) }));
    // The first repository takes 160,000 characters, so ten more bodies pass 256 KiB.
    const session = await started({
      repos: [repoOf(1, "app", padded(8)), repoOf(2, "web", padded(30))],
    });
    const first = await ok(session, { project: "p1" });
    assert.equal(first.progress!.issues_counted, 18);

    // A repository that alone passes the budget leaves the next one unstarted.
    const spent = await started({
      repos: [repoOf(1, "app", padded(14)), repoOf(2, "web", padded(1))],
    });
    const part = await ok(spent, { project: "p1" });
    assert.equal(part.progress!.repos.finished, 1);
    assert.equal(spent.made.filter(({ name }) => name === "web").length, 0);
  });

  it("finishes no Issue past the budget once the request got further", async () => {
    const session = await started({ repos: [
      repoOf(1, "app", [issue(1, { output: 1 })]),
      repoOf(2, "web", [issue(1, { output: 2 }, { earlier: 12 })]),
    ] });
    const [first, last] = await parts(session);
    assert.deepEqual(
      [first.progress!.repos.finished, first.progress!.issues_counted], [1, 1]);
    assert.deepEqual([last.complete, last.issues_counted], [true, 2]);
  });

  it("stops after 4 pages of Issues over all repositories", async () => {
    const many = Array.from({ length: 120 }, (_, i) => issue(i + 1, { output: 1 }));
    const session = await started({
      repos: [repoOf(1, "app", many), repoOf(2, "web", many)],
    });
    const all = await parts(session);
    assert.equal(all.length, 2);
    assert.equal(all[0].progress!.repos.finished, 1);
    assert.equal(all.at(-1)!.issues_counted, 240);
  });

  it("lists a repository without any usage with zeros", async () => {
    const session = await started({
      repos: [repoOf(2, "web"), repoOf(1, "app", [issue(1, { output: 5 })])],
    });
    const found = await ok(session, { project: "p1", org: "ann" });
    assert.deepEqual(found.repos, [
      { repo: "ann/app", issues_counted: 1, tokens: 5, retry_tokens: 0,
        retry_share: 0 },
      { repo: "ann/web", issues_counted: 0, tokens: 0, retry_tokens: 0,
        retry_share: null },
    ]);
  });

  it("names a repository that is not found and reads the others", async () => {
    const session = await started({ repos: [
      { ...repoOf(1, "app"), fail: "gone" },
      repoOf(2, "web", [issue(1, { output: 5 })]),
    ] });
    const found = await ok(session, { project: "p1" });
    assert.equal(found.complete, false);
    assert.deepEqual(found.unread.map(({ repo, code }) => [repo, code]),
      [["ann/app", "NOT_FOUND"]]);
    assert.deepEqual(found.repos.map(({ repo }) => repo), ["ann/web"]);
  });

  it("leaves the rest to the next part after GitHub did not answer", async () => {
    const session = await started({ repos: [
      { ...repoOf(1, "app"), fail: "down" },
      repoOf(2, "web", [
        issue(1, { output: 5 }),
        { number: 2, body: "<!-- nibfin:usage -->\nedited" },
        issue(3, { output: 7 }, { author: person }),
      ]),
    ] });
    const [first, last] = await parts(session);
    assert.deepEqual(first.unread.map(({ code }) => code), ["GITHUB_UNAVAILABLE"]);
    assert.equal(first.progress!.tokens, 0);
    assert.equal(last.complete, false);
    assert.deepEqual(last.unread.map(({ repo }) => repo), ["ann/app"]);
    assert.equal(last.issues_counted, 1);
    assert.equal(last.skipped.unreadable.count, 1);
  });

  it("keeps skipped comments and an unread repository of an earlier part", async () => {
    const session = await started({ repos: [
      { ...repoOf(1, "app"), fail: "gone" },
      repoOf(2, "web", [
        { number: 0, body: "<!-- nibfin:usage -->\nedited" },
        ...large(30, spec),
      ]),
    ] });
    const all = await parts(session);
    assert.ok(all.length > 1);
    const last = all.at(-1)!;
    assert.deepEqual(last.unread.map(({ code }) => code), ["NOT_FOUND"]);
    assert.equal(last.skipped.unreadable.count, 1);
    assert.equal(last.skipped.unreadable.urls.length, 1);
    assert.equal(last.complete, false);
  });

  it("counts skipped comments without calling the sum incomplete", async () => {
    const session = await started({ repos: [repoOf(1, "app",
      Array.from({ length: 12 }, (_, i) =>
        ({ number: i + 1, body: "<!-- nibfin:usage -->\nedited" })))] });
    const found = await ok(session, { project: "p1" });
    assert.equal(found.complete, true);
    assert.equal(found.skipped.unreadable.count, 12);
    assert.equal(found.skipped.unreadable.urls.length, 10);
  });

  it("says why a repository is not in the list", async () => {
    const repos = [repoOf(1, "app", [issue(1, { output: 5 })]), repoOf(2, "web")];
    const whole = await ok(await started({ repos, listed: [1] }), { project: "p1" });
    assert.equal(whole.complete, false);
    assert.deepEqual(whole.unread.map(({ repo, code }) => [repo, code]),
      [["ann/web", "REPO_NOT_LISTED"]]);
    assert.match(whole.unread[0].message,
      /account ann; the list does not tell whether the App or your access/);

    const cut = await ok(
      await started({ repos, listed: [1], total: 500 }), { project: "p1" });
    assert.equal(cut.complete, false);
    assert.deepEqual(cut.unread.map(({ code }) => code), ["LISTING_CAPPED"]);
  });

  it("names a repository that went while it was being read", async () => {
    for (const [change, code] of [
      [{ listed: [2] }, "REPO_NOT_LISTED"],
      [{ listed: [2], total: 500 }, "LISTING_CAPPED"],
      [{ members: [2] }, "LEFT_PROJECT"],
    ] as const) {
      const session = await started({ repos: two() });
      let part = await ok(session, { project: "p1" });
      const counted = part.progress!.issues_counted;
      assert.equal(part.progress!.repos.finished, 0);
      Object.assign(session.world, change);
      while (part.next_cursor !== undefined) {
        part = await ok(session, { cursor: part.next_cursor });
      }
      assert.equal(part.complete, false);
      assert.deepEqual(part.unread.map((found) => [found.repo, found.code]),
        [["ann/app", code]]);
      assert.equal(part.repos[0].issues_counted, counted);
      assert.equal(part.issues_counted, counted + 12);
    }
  });

  it("ends with what it has when the cursor would be too long", async () => {
    const titled = large(30, spec).map((found) =>
      ({ ...found, title: "題".repeat(3000) }));
    const session = await started({
      repos: [repoOf(1, "app", titled), repoOf(2, "web")],
    });
    const [found, ...rest] = await parts(session);
    assert.equal(rest.length, 0);
    assert.equal(found.complete, false);
    assert.ok(found.issues_counted > 0);
    assert.deepEqual(found.unread.map(({ repo, code }) => [repo, code]),
      [["ann/app", "CURSOR_CAPPED"], ["ann/web", "CURSOR_CAPPED"]]);
  });

  /** `reply` as after a followed redirect, which counts as two subrequests. */
  const redirected = (body: unknown, status = 200) =>
    Object.defineProperty(reply(body, status), "redirected", { value: true });

  /**
   * Three repositories of which the first two take 16 subrequests each: every read
   * succeeds on its fourth attempt, and each attempt is redirected, so counts twice.
   * `third` answers the attempts of the third repository's reads, counted from 1.
   */
  async function costly(third: (attempt: number, read: () => Response) => Response) {
    const session = await started({ repos: ["a", "b", "c"].map((name, i) =>
      repoOf(i + 1, name, [issue(1, { output: 1 })])) });
    let attempts = 0;
    session.world.instead = (path) => {
      if (path !== "/graphql") {
        // Past the third repository's reads, only a refreshed token lists again.
        return attempts > 16 && path === "/user/installations"
          ? redirected({}, 502)
          : undefined;
      }
      attempts += 1;
      const { query, name, ids } = session.made.at(-1)!;
      const read = () =>
        graphql(session.world, query, { name: name!, after: null, ids });
      if (attempts > 16) {
        return third(attempts - 16, read);
      }
      return attempts % 4 === 0
        ? Object.defineProperty(read(), "redirected", { value: true })
        : redirected({}, 502);
    };
    return session;
  }

  it("stops at the last recorded place when the subrequests run out", async () => {
    // The listing succeeds on its third attempt; the bodies' retries then do not fit.
    const session = await costly((attempt, read) => attempt === 3
      ? Object.defineProperty(read(), "redirected", { value: true })
      : redirected({}, 502));
    const found = await ok(session, { project: "p1" });
    assert.equal(found.progress!.repos.finished, 2);
    assert.deepEqual(found.unread, []);
    session.world.instead = undefined;
    const last = await ok(session, { cursor: found.next_cursor });
    assert.deepEqual([last.complete, last.issues_counted], [true, 3]);
  });

  it("asks to call again when a refreshed token leaves too few calls", async () => {
    const session = await costly((attempt) =>
      attempt === 1 ? redirected({}, 401) : reply({}, 401));
    assert.match(await refused(session, { project: "p1" }), /^TRY_AGAIN/);
  });

  it("signs the user out when the token is refused twice", async () => {
    const session = await started({ repos: [repoOf(1, "app")] });
    session.world.instead = (path) =>
      path === "/graphql" ? reply({}, 401) : undefined;
    const answer = await session.send({ project: "p1" });
    assert.equal(answer.status, 401);
  });

  it("refuses a project it does not know", async () => {
    const session = await started({ repos: [] });
    assert.match(await refused(session, { project: "p2" }), /^PROJECT_UNKNOWN/);
  });

  it("takes exactly one of `repo` and `project`", async () => {
    const session = await started({ repos: [repoOf(1, "app")] });
    for (const args of [
      { repo: "ann/app", project: "p1" },
      {},
      { repo: "ann/app", org: "bob" },
    ]) {
      assert.match(await refused(session, args), /^INVALID_ARGUMENT/);
    }
    assert.equal((await ok(session, { repo: "ann/app", org: "Ann" })).complete, true);
  });

  it("refuses a cursor of another call", async () => {
    const session = await started({ repos: two() });
    const first = await ok(session, { project: "p1", since: "2026-12-07" });
    const cursor = first.next_cursor!;
    const changed = `${cursor.slice(0, 40)}${cursor[40] === "A" ? "B" : "A"}` +
      cursor.slice(41);
    for (const args of [
      { cursor, project: "p2" },
      { cursor, project: "p1", org: "bob" },
      { cursor: changed, project: "p1" },
      { cursor: "a".repeat(30_000), project: "p1" },
      { cursor: "!", project: "p1" },
    ]) {
      assert.match(await refused(session, args), /^CURSOR_INVALID.*`project`/);
    }
    for (const args of [{ cursor: "!" }, { cursor: changed, repo: "ann/app" }]) {
      assert.match(await refused(session, args), /^CURSOR_INVALID/);
    }
    for (const args of [{ since: "2026-12-08" }, { until: "2026-12-12" }]) {
      assert.match(await refused(session, { cursor, ...args }), /^INVALID_ARGUMENT/);
    }
    const next = await ok(session,
      { cursor, project: "p1", org: "ANN", since: "2026-12-07" });
    assert.equal(next.since, first.since);
    // A repository's cursor names its repository, without `repo` too.
    const repo = Buffer.from(JSON.stringify({
      v: 1, repo: "ann/app", since: first.since, until: first.until,
      after: null, created: null, number: 0,
    })).toString("base64url");
    assert.equal((await ok(session, { cursor: repo })).issues_counted > 0, true);
    assert.match(await refused(session, { cursor: repo, project: "p1" }),
      /^CURSOR_INVALID/);
  });

  it("describes both ways", async () => {
    const h = harness();
    const { access } = await signedIn(h);
    const answer = await rpc(h, access, call("tools/list"));
    const { result } = await answer.json() as { result: { tools: Array<{
      name: string;
      description: string;
      inputSchema: { properties: object; required?: string[] };
    }>; }; };
    const tool = result.tools.find(({ name }) => name === "usage_summary")!;
    assert.match(tool.description, /exactly one of `repo` or `project`/);
    assert.match(tool.description, /only that last answer's numbers and add nothing/);
    assert.match(tool.description, /`unread` is not empty/);
    assert.equal(tool.inputSchema.required, undefined);
    assert.ok("project" in tool.inputSchema.properties);
    assert.ok("org" in tool.inputSchema.properties);
  });
});
