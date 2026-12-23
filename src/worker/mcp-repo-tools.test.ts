// The read-only repository and Issue tools, run through the MCP endpoint over a fake
// GitHub.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import "./fake-cloudflare.test.ts";
import { call, harness, type Harness, rpc, signedIn } from "./fake-mcp.test.ts";
import type { Reply } from "./fake-worker.test.ts";

let logMock: ReturnType<typeof mock.method>;
beforeEach(() => {
  logMock = mock.method(console, "log", () => {});
});
afterEach(() => logMock.mock.restore());

const repo = "acme/app";
const base = `GET /repos/${repo}`;
const ok = (body: unknown): Reply => ({ status: 200, body });
const missing: Reply = { status: 404 };
const access = ok({
  full_name: repo, default_branch: "main", permissions: { pull: true },
});
const base64 = (data: string | Uint8Array) => Buffer.from(data).toString("base64");
const file = (data: string | Uint8Array) =>
  ok({ type: "file", encoding: "base64", content: base64(data), sha: "f1", size: 1 });

interface ToolResult {
  content: Array<{ text: string }>;
  structuredContent: Record<string, unknown>;
  isError?: boolean;
}

async function started(routes: Record<string, Reply | Reply[]> = {}) {
  const h = harness(routes);
  const { access: token } = await signedIn(h);
  return { h, token };
}

async function tool(h: Harness, token: string, name: string, args: object) {
  const answer = await rpc(h, token, call("tools/call", { name, arguments: args }));
  return await answer.json() as { result: ToolResult; error?: { message: string } };
}

async function run(
  routes: Record<string, Reply | Reply[]>,
  name: string,
  args: object = {},
) {
  const { h, token } = await started(routes);
  const { result } = await tool(h, token, name, { repo, ...args });
  assert.ok(!result.isError, result.content[0].text);
  return { h, data: result.structuredContent };
}

async function refusal(
  routes: Record<string, Reply | Reply[]>,
  name: string,
  args: object = {},
) {
  const { h, token } = await started(routes);
  const { result } = await tool(h, token, name, { repo, ...args });
  assert.equal(result.isError, true);
  return { h, text: result.content[0].text };
}

const asked = (h: Harness, path: string) =>
  h.deps.calls.filter((made) => made.url === path);

describe("scope_guide", () => {
  it("says when the bundle has no guide", async () => {
    const { h, token } = await started();
    const { result } = await tool(h, token, "scope_guide", {});
    assert.match(result.content[0].text, /^GUIDE_NOT_BUNDLED:/);
  });

  it("answers the bundled guide without asking GitHub", async () => {
    const globals = globalThis as {
      NIBFIN_SCOPE_SKILL?: string; NIBFIN_SHAPE_SKILL?: string;
    };
    globals.NIBFIN_SCOPE_SKILL = base64("scope");
    globals.NIBFIN_SHAPE_SKILL = base64("## Investigation for Scope");
    try {
      const { h, token } = await started();
      const before = h.deps.calls.length;
      const { result } = await tool(h, token, "scope_guide", {});
      assert.equal(result.structuredContent.scope_skill, "scope");
      assert.equal(h.deps.calls.length, before);
    } finally {
      delete globals.NIBFIN_SCOPE_SKILL;
      delete globals.NIBFIN_SHAPE_SKILL;
    }
  });
});

describe("repo_tree", () => {
  const tree = (truncated: boolean, ...paths: string[]) => ok({
    sha: "t1",
    truncated,
    tree: paths.map((path) => ({ path, type: "blob", size: 3 })),
  });

  it("lists the default branch, sorted, with the user's token", async () => {
    const { h, data } = await run({
      [base]: access,
      [`${base}/git/trees/main`]: ok({
        sha: "t1",
        tree: [
          { path: "src", type: "tree" },
          { path: "b", type: "blob", size: 3 },
          { path: "a", type: "commit" },
          { path: "b", type: "other" },
        ],
      }),
    }, "repo_tree");
    assert.deepEqual(data, {
      entries: [
        { path: "a", type: "submodule" },
        { path: "b", type: "file", size: 3 },
        { path: "b", type: "other" },
        { path: "src", type: "dir" },
      ],
      page: 1,
    });
    const [made] = asked(h, `/repos/${repo}/git/trees/main`);
    assert.equal(made.query, "?recursive=1");
    assert.equal(made.auth, "Bearer ghu_secret1");
  });

  it("pages a long list of a given ref", async () => {
    const paths = Array.from({ length: 1001 }, (_, i) => String(i).padStart(4, "0"));
    const routes = { [`${base}/git/trees/feat%2Fx`]: tree(false, ...paths) };
    const first = await run(routes, "repo_tree", { ref: "feat/x" });
    assert.equal(first.data.next_page, 2);
    const second = await run(routes, "repo_tree", { ref: "feat/x", page: 2 });
    assert.deepEqual(second.data.entries, [{ path: "1000", type: "file", size: 3 }]);
    assert.equal(second.data.next_page, undefined);
  });

  it("lists the root of a truncated tree and says so", async () => {
    const { data } = await run({
      [`${base}/git/trees/v1`]: tree(true, "deep/file"),
      [`${base}/git/trees/t1`]: tree(false, "deep"),
    }, "repo_tree", { ref: "v1" });
    assert.equal(data.truncated, true);
    assert.match(data.note as string, /`path`/);
    assert.deepEqual(data.entries, [{ path: "deep", type: "file", size: 3 }]);
  });

  it("lists a directory", async () => {
    const { h, data } = await run({
      [`${base}/contents/a%20b/c`]: ok([{ path: "a b/c/d", type: "file", size: 1 }]),
    }, "repo_tree", { path: "a b/c", ref: "dev" });
    assert.deepEqual(data.entries, [{ path: "a b/c/d", type: "file", size: 1 }]);
    assert.equal(data.truncated, undefined);
    assert.equal(asked(h, `/repos/${repo}/contents/a%20b/c`)[0].query, "?ref=dev");
    const many = Array.from({ length: 1000 }, (_, i) => ({ path: `d/${i}` }));
    const full = await run(
      { [`${base}/contents/d`]: ok(many) }, "repo_tree", { path: "d" });
    assert.equal(full.data.truncated, true);
  });

  it("refuses a file, a missing repository and a broken answer", async () => {
    const asFile = await refusal(
      { [`${base}/contents/f`]: file("x") }, "repo_tree", { path: "f" });
    assert.match(asFile.text, /^NOT_A_DIRECTORY:.*repo_read/);
    const hidden = await refusal({ [base]: missing }, "repo_tree");
    assert.match(hidden.text, /^NOT_FOUND:/);
    assert.deepEqual(hidden.h.deps.waits, []);
    const noRef = await refusal(
      { [`${base}/git/trees/x`]: missing }, "repo_tree", { ref: "x" });
    assert.match(noRef.text, /^NOT_FOUND:/);
    const empty = await refusal(
      { [`${base}/git/trees/x`]: ok({}) }, "repo_tree", { ref: "x" });
    assert.match(empty.text, /^GITHUB_UNAVAILABLE:/);
  });

  it("answers a 403 as unavailable after the retries", async () => {
    const { h, text } = await refusal(
      { [`${base}/git/trees/x`]: { status: 403 } }, "repo_tree", { ref: "x" });
    assert.match(text, /^GITHUB_UNAVAILABLE:/);
    assert.deepEqual(h.deps.waits, [1, 4, 9]);
  });

  it("refreshes a token GitHub refuses once", async () => {
    const { h } = await run({
      [`${base}/git/trees/x`]: [
        ...Array<Reply>(4).fill({ status: 401 }), tree(false),
      ],
    }, "repo_tree", { ref: "x" });
    const made = asked(h, `/repos/${repo}/git/trees/x`);
    assert.equal(made.at(-1)!.auth, "Bearer ghu_secret2");
  });
});

describe("repo_read", () => {
  const read = (data: string | Uint8Array, args: object = {}) =>
    run({ [`${base}/contents/f`]: file(data) }, "repo_read", { path: "f", ...args });

  it("reads a whole file or a range of its lines", async () => {
    assert.deepEqual((await read("一\ntwo\nthree\n")).data, {
      path: "f", ref: null, sha: "f1", start_line: 1, end_line: 3, total_lines: 3,
      content: "一\ntwo\nthree",
    });
    const { data } = await read("a\nb\nc", { start_line: 2, end_line: 2, ref: "dev" });
    assert.equal(data.content, "b");
    assert.equal(data.ref, "dev");
    assert.equal(data.next_start_line, undefined);
    const past = await read("a", { end_line: 9 });
    assert.equal(past.data.end_line, 1);
    const empty = await read("");
    assert.deepEqual([empty.data.content, empty.data.total_lines], ["", 0]);
  });

  it("caps an answer by lines and by bytes", async () => {
    const lines = await read("x\n".repeat(1500));
    assert.equal(lines.data.end_line, 1000);
    assert.equal(lines.data.next_start_line, 1001);
    const bytes = await read(`${"x".repeat(40_000)}\n`.repeat(3));
    assert.equal(bytes.data.end_line, 1);
    assert.equal(bytes.data.next_start_line, 2);
    const long = await read(`${"一".repeat(30_000)}\nb`);
    assert.equal(long.data.line_cut, true);
    assert.equal(long.data.content, "一".repeat(21_845));
    assert.equal(long.data.next_start_line, 2);
  });

  it("refuses a range outside the file", async () => {
    const routes = { [`${base}/contents/f`]: file("a\n") };
    for (const args of [{ start_line: 2 }, { start_line: 3, end_line: 2 }]) {
      const { text } = await refusal(routes, "repo_read", { path: "f", ...args });
      assert.match(text, /^INVALID_ARGUMENT:/);
    }
  });

  it("refuses directories, large and binary files", async () => {
    for (const [reply, code] of [
      [ok([]), "NOT_A_FILE"],
      [ok({ type: "submodule" }), "NOT_A_FILE"],
      [ok({ type: "file", encoding: "none", content: "", size: 2e6 }),
        "FILE_TOO_LARGE"],
      [file(new Uint8Array([97, 0])), "BINARY_FILE"],
      [file(new Uint8Array([0xff, 0xfe])), "BINARY_FILE"],
      [missing, "NOT_FOUND"],
    ] as const) {
      const { text } = await refusal(
        { [`${base}/contents/f`]: reply }, "repo_read", { path: "f" });
      assert.ok(text.startsWith(`${code}:`), text);
    }
  });

  it("keeps every request on its endpoint", async () => {
    for (const args of [
      { path: "../x" }, { path: "a//b" }, { path: "./a" }, { path: "a", ref: ".." },
    ]) {
      const { h, text } = await refusal({}, "repo_read", args);
      assert.match(text, /^INVALID_ARGUMENT:/);
      assert.ok(!h.deps.calls.some((made) => made.url.startsWith("/repos")));
    }
    const dots = await refusal({}, "repo_tree", { ref: ".." });
    assert.match(dots.text, /^INVALID_ARGUMENT:/);
  });

  it("stores and logs nothing of what it reads", async () => {
    const { h } = await read("TOP-SECRET-CODE");
    assert.ok(!h.stored().includes("TOP-SECRET"));
    assert.ok(!JSON.stringify(logMock.mock.calls).includes("TOP-SECRET"));
  });
});

describe("code_search", () => {
  const search = "GET /search/code";
  const item = (fullName: string, matches?: object[]) => ({
    path: "a.ts", sha: "s", text_matches: matches,
    repository: { full_name: fullName },
  });
  const found = (total: number, ...items: object[]) =>
    ok({ total_count: total, incomplete_results: false, items });

  it("notes an answer that does not prove the code is absent", async () => {
    const note = "GitHub's search may have missed code, for example in a repository " +
      "it has not indexed yet, so this answer does not prove the code is absent. " +
      "`repo_tree` and `repo_read` read the files directly.";
    for (const [total, incomplete, items, page, expected] of [
      [0, false, [], 1, note],
      [0, false, [], 2, note],
      [3, false, [item("other/x")], 1, note],
      [0, true, [], 1, note],
      [60, true, [], 2, note],
      [1, true, [item(repo)], 1, note],
      [60, true, [item(repo)], 2, note],
      [1, false, [item(repo)], 1, undefined],
      [60, false, [item(repo)], 2, undefined],
      [60, false, [], 2, undefined],
    ] as const) {
      const reply = ok({ total_count: total, incomplete_results: incomplete, items });
      const { data } = await run(
        { [search]: reply }, "code_search", { query: "a", page });
      const message = JSON.stringify([total, incomplete, items.length, page]);
      assert.equal(data.note, expected, message);
      assert.equal("note" in data, expected !== undefined, message);
    }
  });

  it("searches the one repository and answers fragments", async () => {
    const { h, data } = await run({
      [search]: found(
        51, item("Acme/App", [{ fragment: "hit" }]), item("other/x"), item(repo)),
    }, "code_search", { query: "a OR \"b \\\" c\"" });
    assert.deepEqual(data, {
      total_count: 51,
      incomplete_results: false,
      items: [
        { path: "a.ts", sha: "s", fragments: ["hit"] },
        { path: "a.ts", sha: "s", fragments: [] },
      ],
      page: 1,
      next_page: 2,
    });
    const [made] = asked(h, "/search/code");
    assert.equal(new URLSearchParams(made.query).get("q"),
      "a OR \"b \\\" c\" repo:acme/app");
    const last = await run(
      { [search]: found(2000) }, "code_search", { query: "a", page: 20 });
    assert.equal(last.data.next_page, undefined);
  });

  it("refuses a query reaching further before asking GitHub", async () => {
    for (const query of [
      "x repo:o/r", "-ORG:o x", "user:u", "\"x", "x\\", "a".repeat(257),
      "a OR b OR c OR d OR e OR f OR g",
    ]) {
      const { h, text } = await refusal({}, "code_search", { query });
      assert.match(text, /^INVALID_ARGUMENT:/, query);
      assert.equal(asked(h, "/search/code").length, 0);
    }
    const { h, token } = await started();
    const { error } = await tool(h, token, "code_search",
      { repo, query: "a", page: 21 });
    assert.equal(error!.message, "Invalid argument: page");
  });

  it("names GitHub's refusals", async () => {
    for (const [reply, code] of [
      [{ status: 422 }, "QUERY_INVALID"],
      [{ status: 403 }, "GITHUB_UNAVAILABLE"],
      [missing, "NOT_FOUND"],
      [ok({}), "GITHUB_UNAVAILABLE"],
    ] as const) {
      const { text } = await refusal({ [search]: reply }, "code_search", { query: "a" });
      assert.ok(text.startsWith(`${code}:`), text);
    }
  });
});

describe("issue_search", () => {
  const graphql = "POST /graphql";
  const connection = (totalCount: number, nodes: unknown[]) => ({ totalCount, nodes });
  const issue = (number: number, extra: object = {}) => ({
    number,
    title: `T${number}`,
    url: `u${number}`,
    state: "OPEN",
    stateReason: null,
    repository: { nameWithOwner: "Acme/App" },
    labels: connection(1, [{ name: "scope" }]),
    assignees: connection(1, [{ login: "ann" }]),
    issueDependenciesSummary: { totalBlockedBy: 1 },
    blockedBy: {
      nodes: [{
        number: 1, title: "b", state: "CLOSED",
        repository: { nameWithOwner: "o/r" },
      }],
    },
    ...extra,
  });
  const page = (nodes: unknown[], hasNextPage = false) =>
    ({ nodes, pageInfo: { hasNextPage, endCursor: "c1" } });
  const listed = (...nodes: unknown[]) =>
    ok({ data: { repository: { issues: { totalCount: 1, ...page(nodes) } } } });
  const sent = (h: Harness) =>
    (asked(h, "/graphql")[0].body as { query: string; variables: object });

  it("lists the Issues with labels, Assignees and blockers", async () => {
    const { h, data } = await run({ [graphql]: listed(issue(2)) }, "issue_search");
    assert.deepEqual(data, {
      issues: [{
        number: 2, title: "T2", url: "u2", state: "OPEN", state_reason: null,
        labels: ["scope"], assignees: ["ann"],
        blocked_by: [{ repo: "o/r", number: 1, title: "b", state: "CLOSED" }],
      }],
      total_count: 1,
      next_cursor: null,
    });
    assert.deepEqual(sent(h).variables, {
      owner: "acme", name: "app", first: 50, states: null, labels: null,
    });
  });

  it("flags cut lists and passes the filters and the cursor", async () => {
    const cut = issue(3, {
      labels: connection(21, []),
      assignees: { totalCount: 11 },
      issueDependenciesSummary: { totalBlockedBy: 2 },
      blockedBy: { nodes: [null] },
    });
    const { h, data } = await run({
      [graphql]: ok({
        data: { repository: { issues: { totalCount: 60, ...page([cut], true) } } },
      }),
    }, "issue_search", { state: "open", labels: "a, b ,", cursor: "c0" });
    const [shown] = data.issues as Array<Record<string, unknown>>;
    assert.deepEqual(
      [shown.labels_complete, shown.assignees_complete, shown.blocked_by_complete],
      [false, false, false]);
    assert.equal(data.next_cursor, "c1");
    assert.deepEqual(sent(h).variables, {
      owner: "acme", name: "app", first: 50, after: "c0", states: ["OPEN"],
      labels: ["a", "b"],
    });
  });

  it("searches free text within the repository, without pull requests", async () => {
    const elsewhere = issue(4, { repository: { nameWithOwner: "o/r" } });
    const reply = ok({
      data: {
        repository: { id: "R" },
        search: { issueCount: 3, ...page([issue(5), elsewhere, {}]) },
      },
    });
    const { h, data } = await run({ [graphql]: reply }, "issue_search",
      { query: "bug OR crash", state: "closed", labels: "x \"y\"" });
    assert.deepEqual((data.issues as Array<{ number: number }>).map((i) => i.number),
      [5]);
    assert.equal(data.total_count, 3);
    assert.match(data.note as string, /1,000/);
    assert.equal((sent(h).variables as { search: string }).search,
      "repo:acme/app is:issue is:closed label:\"x \\\"y\\\"\" bug OR crash");
    const all = await run({ [graphql]: reply }, "issue_search", { query: "bug" });
    assert.equal((sent(all.h).variables as { search: string }).search,
      "repo:acme/app is:issue bug");
  });

  it("refuses a query naming another repository", async () => {
    const { h, text } = await refusal({}, "issue_search", { query: "repo:o/r" });
    assert.match(text, /^INVALID_ARGUMENT:/);
    assert.equal(asked(h, "/graphql").length, 0);
  });

  it("retries GraphQL errors and answers without data", async () => {
    const errors = ok({ data: { repository: null }, errors: [{ type: "FORBIDDEN" }] });
    const { h } = await run(
      { [graphql]: [errors, ok({}), ok({ data: null }), listed()] }, "issue_search");
    assert.deepEqual(h.deps.waits, [1, 4, 9]);
    const mixed = ok({ errors: [{ type: "NOT_FOUND" }, { type: "RATE_LIMITED" }] });
    for (const reply of [mixed, ok({ errors: [] }), { status: 403 }]) {
      const { text } = await refusal({ [graphql]: reply }, "issue_search");
      assert.match(text, /^GITHUB_UNAVAILABLE:/);
    }
  });

  it("answers a repository the user cannot see without retrying", async () => {
    for (const body of [
      { data: { repository: null }, errors: [{ type: "NOT_FOUND" }] },
      { data: { repository: null } },
    ]) {
      const { h, text } = await refusal({ [graphql]: ok(body) }, "issue_search");
      assert.match(text, /^NOT_FOUND:/);
      assert.deepEqual(h.deps.waits, []);
    }
    const broken = await refusal(
      { [graphql]: ok({ data: { repository: {} } }) }, "issue_search");
    assert.match(broken.text, /^GITHUB_UNAVAILABLE:/);
  });
});
