// The MCP tools that change things, run directly against a fake GitHub: what each
// previews, writes, refuses and reads back.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fakeDeps, type Reply } from "./fake-worker.test.ts";
import { graphql, issueIn } from "./github-issues.ts";
import { answerTool } from "./mcp-answer.ts";
import { pauseTool, resumeTool } from "./mcp-pause.ts";
import { requestTool } from "./mcp-request.ts";
import { argumentsOf, type IssueTool } from "./mcp-issue-tool.ts";
import type { ToolContext } from "./mcp-tools.ts";

const ok = (body: unknown, status = 200): Reply => ({ status, body });
const user = ok({ id: 1, login: "ann" });
const repository = (permissions: object = { triage: true }) =>
  ok({ full_name: "o/r", permissions });
const url = "https://github.com/o/r/issues/7";

const issue = (over: object = {}) => ({
  number: 7,
  title: "Add x",
  html_url: url,
  state: "open",
  labels: [{ name: "request" }],
  assignees: [{ login: "Ann" }],
  comments: 0,
  ...over,
});

interface Answered {
  isError?: boolean;
  structuredContent: Record<string, unknown>;
}

const context = (deps: ReturnType<typeof fakeDeps>) =>
  ({ deps }) as unknown as ToolContext;

async function run(
  tool: IssueTool,
  routes: Record<string, Reply | Reply[]>,
  args: object,
) {
  const deps = fakeDeps(routes);
  const answer = await tool.run(context(deps), "ghu_x", argumentsOf(args)) as Answered;
  return { ...answer, data: answer.structuredContent, deps };
}

const writes = (deps: ReturnType<typeof fakeDeps>) =>
  deps.calls.filter((item) => item.method !== "GET")
    .map((item) => `${item.method} ${item.url}`);

async function refused(
  tool: IssueTool,
  routes: Record<string, Reply | Reply[]>,
  args: object,
  code: string,
) {
  const deps = fakeDeps(routes);
  await assert.rejects(
    async () => tool.run(context(deps), "ghu_x", argumentsOf(args)), { code });
  return deps;
}

describe("arguments", () => {
  it("refuses what does not match the schema", async () => {
    const target = { repo: "o/r", issue: 7 };
    const filing = { repo: "o/r", title: "t", body: "" };
    const answering = { ...target, text: "yes" };
    for (const [tool, args] of [
      [requestTool, { ...filing, extra: 1 }],
      [requestTool, { ...filing, repo: "o/.." }],
      [requestTool, { ...filing, repo: 3 }],
      [requestTool, { ...filing, title: "  " }],
      [requestTool, { ...filing, title: "t".repeat(257) }],
      [requestTool, { ...filing, body: 1 }],
      [requestTool, { ...filing, confirm: "yes" }],
      [answerTool, { ...answering, issue: 0 }],
      [answerTool, { ...answering, issue: 1.5 }],
      [answerTool, { ...answering, issue: 2 ** 31 }],
      [answerTool, { ...answering, text: " \n" }],
      [pauseTool, {}],
      [pauseTool, { issues: [] }],
      [pauseTool, { issues: Array.from({ length: 21 }, (_, i) =>
        ({ repo: "o/r", issue: i + 1 })) }],
      [pauseTool, { issues: [null] }],
      [resumeTool, { issues: [target, { repo: "O/R", issue: 7 }] }],
    ] as const) {
      const deps = await refused(tool, {}, args, "ARGUMENTS_INVALID");
      assert.equal(deps.calls.length, 0);
    }
  });
});

describe("the request tool", () => {
  const args = { repo: "o/r", title: " Add x ", body: "why" };
  const confirmed = { ...args, confirm: true };
  const base = {
    "GET /user": user,
    "GET /repos/o/r": repository(),
    "GET /repos/o/r/issues": ok([]),
  };

  it("previews without writing", async () => {
    const fresh = await run(requestTool, base, args);
    assert.equal(fresh.data.preview, true);
    assert.deepEqual(fresh.data.issue, { current: "none", after: "a new open Issue" });
    assert.deepEqual(fresh.data.label, { current: "none", after: "request" });
    assert.deepEqual(writes(fresh.deps), []);
    const listing = fresh.deps.calls.find((c) => c.url === "/repos/o/r/issues")!;
    assert.equal(listing.query, "?creator=ann&state=open&per_page=100");
    const again = await run(requestTool,
      { ...base, "GET /repos/o/r/issues": ok([issue()]) }, args);
    assert.equal(again.data.label, "no change needed");
    assert.equal(again.data.assignee, "no change needed");
    const bare = await run(requestTool, {
      ...base,
      "GET /repos/o/r/issues": ok([issue({ labels: [], assignees: [] })]),
    }, args);
    assert.deepEqual(bare.data.assignee, { current: "none", after: "ann" });
  });

  it("creates the Issue and reads it back", async () => {
    const { data, deps } = await run(requestTool, {
      ...base,
      "GET /repos/o/r/issues":
        ok([issue({ pull_request: {} }), issue({ title: "Other" })]),
      "POST /repos/o/r/issues": ok(issue(), 201),
      "GET /repos/o/r/issues/7": ok(issue()),
    }, confirmed);
    assert.deepEqual(data, {
      repo: "o/r",
      issue: 7,
      url,
      title: "Add x",
      labelled: true,
      assigned: true,
      existing: false,
    });
    assert.deepEqual(writes(deps), ["POST /repos/o/r/issues"]);
    assert.deepEqual(deps.calls.find((c) => c.method === "POST")!.body,
      { title: "Add x", body: "why", labels: ["request"], assignees: ["ann"] });
  });

  it("fills in an earlier request instead of filing another", async () => {
    const { data, deps } = await run(requestTool, {
      ...base,
      "GET /repos/o/r/issues": ok([issue({ labels: [], assignees: [] })]),
      "POST /repos/o/r/issues/7/labels": ok([]),
      "POST /repos/o/r/issues/7/assignees": ok(issue()),
      "GET /repos/o/r/issues/7": ok(issue()),
    }, confirmed);
    assert.equal(data.existing, true);
    assert.deepEqual(writes(deps),
      ["POST /repos/o/r/issues/7/labels", "POST /repos/o/r/issues/7/assignees"]);
  });

  it("reports what the read-back misses", async () => {
    const bare = issue({ labels: [], assignees: [] });
    for (const read of [ok(bare), ok(undefined, 404)]) {
      await refused(requestTool, {
        ...base,
        "POST /repos/o/r/issues": ok(bare, 201),
        "POST /repos/o/r/issues/7/labels": { status: 403 },
        "POST /repos/o/r/issues/7/assignees": { status: 403 },
        "GET /repos/o/r/issues/7": read,
      }, confirmed, "REQUEST_INCOMPLETE");
    }
    await refused(requestTool, {
      ...base,
      "POST /repos/o/r/issues": ok(bare, 201),
      "POST /repos/o/r/issues/7/labels": { status: 401 },
    }, confirmed, "USER_TOKEN_INVALID");
  });

  it("takes an Issue a failed attempt created instead of sending it again", async () => {
    const { data, deps } = await run(requestTool, {
      ...base,
      "GET /repos/o/r/issues": [ok([]), ok([issue()])],
      "POST /repos/o/r/issues": { status: 502 },
      "GET /repos/o/r/issues/7": ok(issue()),
    }, confirmed);
    assert.equal(data.issue, 7);
    assert.equal(data.existing, false);
    assert.deepEqual(writes(deps), ["POST /repos/o/r/issues"]);
  });

  it("names a refused token the check before a re-sent create meets", async () => {
    await refused(requestTool, {
      ...base,
      "GET /repos/o/r/issues": [ok([]), { status: 401 }],
      "POST /repos/o/r/issues": { status: 502 },
    }, confirmed, "USER_TOKEN_INVALID");
  });

  it("needs a repository the user has triage on", async () => {
    for (const [reply, code] of [
      [{ status: 404 }, "REPO_NOT_FOUND"],
      [repository({ pull: true }), "TRIAGE_REQUIRED"],
    ] as const) {
      const deps = await refused(
        requestTool, { ...base, "GET /repos/o/r": reply }, confirmed, code);
      assert.deepEqual(writes(deps), []);
    }
  });

  it("fails on answers that are no Issue", async () => {
    for (const reply of [ok({}), ok([{}])]) {
      await refused(requestTool, { ...base, "GET /repos/o/r/issues": reply },
        args, "GITHUB_UNAVAILABLE");
    }
  });
});

describe("the answer tool", () => {
  const args = { repo: "o/r", issue: 7, text: "Use A" };
  const confirmed = { ...args, confirm: true };
  const pending = (comments: number, over: object = {}) =>
    ok(issue({ labels: [{ name: "pending" }, { name: "bug" }], comments, ...over }));
  const comment = (body: string, at = "2026-01-01T00:00:00Z", by = "bot") => ({
    body,
    updated_at: at,
    html_url: `${url}#c`,
    user: by === "bot" ? { login: "nibfin", type: "Bot" } : { login: by, type: "User" },
  });
  const record = "<!-- nibfin:repair -->\n<!-- nibfin:repair-state " +
    "for=0123456789abcdef status=needs-person action=advice handled= -->";
  const note = "<!-- nibfin:pending -->\nstopped";
  const routes = (comments: object[], reads: Reply[] = []) => ({
    "GET /user": user,
    "GET /repos/o/r": repository(),
    "GET /repos/o/r/issues/7":
      [pending(comments.length), ...reads],
    "GET /repos/o/r/issues/7/comments": ok(comments),
    "POST /repos/o/r/issues/7/comments": ok(comment("Use A", undefined, "ann"), 201),
    "DELETE /repos/o/r/issues/7/labels/pending": ok([]),
  });
  const done = ok(issue({ labels: [] }));

  it("previews without writing", async () => {
    const { data, deps } = await run(answerTool, routes([comment(note)]), args);
    assert.deepEqual(data.comment, { current: "none", after: "Use A" });
    assert.deepEqual(data.labels, { current: ["pending", "bug"], after: ["bug"] });
    assert.deepEqual(writes(deps), []);
    const again = await run(
      answerTool, routes([comment("Use A", undefined, "ann")]), args);
    assert.match(again.data.comment as string, /^no change needed/);
  });

  it("comments, then removes pending", async () => {
    const { data, deps } = await run(
      answerTool, routes([comment(note)], [done]), confirmed);
    assert.deepEqual(data, {
      repo: "o/r",
      issue: 7,
      url,
      comment_url: `${url}#c`,
      pending: false,
    });
    assert.deepEqual(writes(deps), [
      "POST /repos/o/r/issues/7/comments",
      "DELETE /repos/o/r/issues/7/labels/pending",
    ]);
  });

  it("takes a comment a failed attempt wrote instead of sending it again", async () => {
    const earlier = comment("Use A", undefined, "ann");
    const last = comment(note);
    const written = { ...earlier, html_url: `${url}#new` };
    const { data, deps } = await run(answerTool, {
      ...routes([earlier, last], [done]),
      "GET /repos/o/r/issues/7/comments":
        [ok([earlier, last]), ok([earlier, last, written])],
      "POST /repos/o/r/issues/7/comments": { status: 502 },
    }, confirmed);
    assert.equal(data.comment_url, `${url}#new`);
    assert.deepEqual(writes(deps), [
      "POST /repos/o/r/issues/7/comments",
      "DELETE /repos/o/r/issues/7/labels/pending",
    ]);
  });

  it("does not post the same answer twice", async () => {
    const { deps } = await run(
      answerTool, routes([comment("Use A", undefined, "ann")], [done]), confirmed);
    assert.deepEqual(writes(deps), ["DELETE /repos/o/r/issues/7/labels/pending"]);
  });

  it("reports a pending label that stayed", async () => {
    for (const read of [pending(1), { status: 404 }]) {
      await refused(answerTool, routes([comment(note)], [read]), confirmed,
        "PENDING_NOT_REMOVED");
    }
  });

  it("refuses a stop an exclusion record covers", async () => {
    const later = "2026-02-01T00:00:00Z";
    for (const comments of [
      [comment(record)],
      [comment(note), comment(record, undefined, "eve")],
      [comment(note), comment(record, later)],
      // The latest record counts, in whatever order they come.
      [comment(note, later), comment(record, "2026-03-01T00:00:00Z"), comment(record)],
      // A person's copy of the note is no cause.
      [comment(record), comment(note, later, "eve")],
    ]) {
      for (const given of [args, confirmed]) {
        const deps = await refused(
          answerTool, routes(comments), given, "EXCLUSION_RECORD");
        assert.deepEqual(writes(deps), []);
      }
    }
  });

  it("names the state as the views do when it refuses a covered stop", async () => {
    const deps = fakeDeps(routes([comment(record)]));
    await assert.rejects(
      async () => answerTool.run(context(deps), "ghu_x", argumentsOf(args)),
      ({ message }: Error) => message.includes("in the state `act`") &&
        !/needs-person|waiting-for-choice/.test(message));
  });

  it("answers a stop newer than every record", async () => {
    const later = "2026-02-01T00:00:00Z";
    for (const comments of [
      [comment(record), comment("<!-- nibfin:scope-request -->\nno", later)],
      [comment("<!-- nibfin:repair -->\nnot a state line")],
    ]) {
      assert.equal((await run(answerTool, routes(comments), args)).data.preview, true);
    }
  });

  it("reads every page, up to five", async () => {
    const full = Array.from({ length: 100 }, () => comment("hi"));
    const { deps } = await run(answerTool, {
      ...routes([]),
      "GET /repos/o/r/issues/7": pending(101),
      "GET /repos/o/r/issues/7/comments": [ok(full), ok([comment("more")])],
    }, args);
    assert.deepEqual(
      deps.calls.filter((c) => c.url.endsWith("/comments")).map((c) => c.query),
      ["?per_page=100&page=1", "?per_page=100&page=2"]);
    const long = await refused(answerTool,
      { ...routes([]), "GET /repos/o/r/issues/7": pending(501) }, confirmed,
      "ISSUE_TOO_LONG");
    assert.deepEqual(writes(long), []);
  });

  it("refuses an Issue that waits for no answer", async () => {
    for (const [reply, code] of [
      [{ status: 404 }, "ISSUE_NOT_FOUND"],
      [pending(0, { pull_request: {} }), "NOT_AN_ISSUE"],
      [pending(0, { state: "closed" }), "ISSUE_CLOSED"],
      [done, "NOT_PENDING"],
    ] as const) {
      await refused(
        answerTool, { "GET /repos/o/r/issues/7": reply }, confirmed, code);
    }
  });

  it("needs triage", async () => {
    for (const reply of [{ status: 404 }, repository({ pull: true })]) {
      const deps = await refused(answerTool,
        { ...routes([]), "GET /repos/o/r": reply }, confirmed, "TRIAGE_REQUIRED");
      assert.deepEqual(writes(deps), []);
    }
  });
});

describe("the pause and resume tools", () => {
  const found = (...names: string[]) =>
    ({ id: "I", labels: { nodes: names.map((name) => ({ name })) } });
  const repo = (role: string | null, issues: object, labels = true) => ({
    viewerPermission: role,
    pause: labels ? { id: "LP" } : null,
    pending: labels ? { id: "LQ" } : null,
    ...issues,
  });
  const answer = (data: object, errors?: object[]) => ok({ data, errors });
  const one = { issues: [{ repo: "o/r", issue: 7 }] };
  const queries = (deps: ReturnType<typeof fakeDeps>) =>
    deps.calls.filter((c) => c.url === "/graphql").map((c) =>
      c.body as { query: string; variables: Record<string, unknown> });

  it("pauses with one mutation and one read-back", async () => {
    const { data, isError, deps } = await run(pauseTool, {
      "POST /graphql": [
        answer({ r0: repo("TRIAGE", { i0: found(), i1: found("pause") }) }),
        answer({}),
        answer({
          r0: repo("TRIAGE", { i0: found("pause"), i1: found("pause", "pending") }),
        }),
      ],
    }, { issues: [{ repo: "o/r", issue: 7 }, { repo: "O/R", issue: 8 }] });
    assert.equal(isError, undefined);
    assert.deepEqual(data.issues, [
      { repo: "o/r", issue: 7, paused: true, pending: false },
      { repo: "O/R", issue: 8, paused: true, pending: true },
    ]);
    const [look, change] = queries(deps);
    assert.deepEqual(look.variables, { o0: "o", n0: "r", i0_0: 7, i0_1: 8 });
    assert.match(change.query, /m0: addLabelsToLabelable.*m1: addLabelsToLabelable/);
    assert.deepEqual(change.variables,
      { t0: "I", l0: ["LP"], t1: "I", l1: ["LP"] });
    assert.equal(queries(deps).length, 3);
  });

  it("resumes by removing pause and pending", async () => {
    const { data, deps } = await run(resumeTool, {
      "POST /graphql": [
        answer({ r0: repo("ADMIN", { i0: found("pause", "pending") }) }),
        { status: 502 },
        { status: 502 },
        { status: 502 },
        { status: 502 },
        answer({ r0: repo("ADMIN", { i0: found() }) }),
      ],
    }, one);
    assert.deepEqual(data.issues,
      [{ repo: "o/r", issue: 7, paused: false, pending: false }]);
    assert.deepEqual(queries(deps)[1].variables, { t0: "I", l0: ["LP", "LQ"] });
  });

  it("writes nothing where there is no label to remove", async () => {
    const { data, deps } = await run(resumeTool, {
      "POST /graphql": answer({ r0: repo("WRITE", { i0: found() }, false) }),
    }, one);
    assert.deepEqual(data.issues,
      [{ repo: "o/r", issue: 7, paused: false, pending: false }]);
    assert.equal(queries(deps).length, 2);
  });

  it("takes an Issue answered without labels as having none", async () => {
    const { data } = await run(resumeTool, {
      "POST /graphql": answer({ r0: repo("WRITE", { i0: { id: "I" } }, false) }),
    }, one);
    assert.deepEqual(data.issues,
      [{ repo: "o/r", issue: 7, paused: false, pending: false }]);
  });

  it("marks an Issue the read-back does not confirm", async () => {
    for (const read of [{ r0: repo("WRITE", { i0: found() }) }, { r0: null }]) {
      const { data, isError } = await run(pauseTool, {
        "POST /graphql": [
          answer({ r0: repo("WRITE", { i0: found() }) }),
          answer({}),
          answer(read),
        ],
      }, one);
      assert.equal(isError, true);
      assert.equal((data.issues as Array<{ code: string }>)[0].code, "NOT_CONFIRMED");
    }
  });

  it("skips the Issues it must not change", async () => {
    const targets = ["a/read", "a/gone", "a/nolabel", "a/ok"]
      .map((name) => ({ repo: name, issue: 1 }));
    const { data, isError } = await run(pauseTool, {
      "POST /graphql": [
        answer({
          r0: repo("READ", { i0: found() }),
          r1: null,
          r2: repo("WRITE", { i0: found() }, false),
          r3: repo("MAINTAIN", { i0: found() }),
        }, [{ type: "NOT_FOUND" }]),
        answer({
          r0: repo("READ", { i0: found() }),
          r1: null,
          r2: repo("WRITE", { i0: found() }, false),
          r3: repo("MAINTAIN", { i0: found() }),
        }, [{ type: "NOT_FOUND" }]),
        answer({
          r0: repo("READ", { i0: found() }),
          r1: null,
          r2: repo("WRITE", { i0: found() }, false),
          r3: repo("MAINTAIN", { i0: found() }),
        }, [{ type: "NOT_FOUND" }]),
        answer({
          r0: repo("READ", { i0: found() }),
          r1: null,
          r2: repo("WRITE", { i0: found() }, false),
          r3: repo("MAINTAIN", { i0: found() }),
        }, [{ type: "NOT_FOUND" }]),
        answer({}),
        answer({ r0: repo("MAINTAIN", { i0: found("pause") }) }),
      ],
    }, { issues: targets });
    assert.equal(isError, undefined);
    assert.deepEqual(
      (data.issues as Array<{ code?: string }>).map((item) => item.code),
      ["TRIAGE_REQUIRED", "ISSUE_NOT_FOUND", "LABEL_MISSING", undefined]);
  });

  it("asks REST where GraphQL names no permission, at most nine times", async () => {
    const targets = Array.from({ length: 12 }, (_, i) => ({ repo: `o/r${i}`, issue: 1 }));
    const data: Record<string, object> = {};
    targets.forEach((_, i) => {
      data[`r${i}`] = repo(null, { i0: i === 11 ? null : found() });
    });
    const routes: Record<string, Reply | Reply[]> = {
      "POST /graphql": answer(data),
      "GET /repos/o/r0": { status: 404 },
      "GET /repos/o/r1": repository({ pull: true }),
    };
    for (let i = 2; i < 9; i += 1) {
      routes[`GET /repos/o/r${i}`] = repository();
    }
    const result = await run(resumeTool, routes, { issues: targets });
    const codes = (result.data.issues as Array<{ code?: string }>).map((i) => i.code);
    assert.deepEqual(codes.slice(0, 3),
      ["ISSUE_NOT_FOUND", "TRIAGE_REQUIRED", undefined]);
    assert.deepEqual(codes.slice(9),
      ["PERMISSION_UNKNOWN", "PERMISSION_UNKNOWN", "ISSUE_NOT_FOUND"]);
    assert.equal(result.deps.calls.filter((c) => c.method === "GET").length, 9);
  });

  it("fails when GraphQL gives no data or refuses the token", async () => {
    for (const [reply, code] of [
      [ok({ errors: [{ message: "rate limited" }] }), "GITHUB_UNAVAILABLE"],
      [{ status: 401 }, "USER_TOKEN_INVALID"],
    ] as const) {
      const deps = await refused(pauseTool, { "POST /graphql": reply }, one, code);
      assert.deepEqual(deps.waits, [1, 4, 9]);
    }
    await refused(pauseTool, {
      "POST /graphql": [
        answer({ r0: repo("WRITE", { i0: found() }) }),
        { status: 401 },
      ],
    }, one, "USER_TOKEN_INVALID");
  });
});

describe("the Issue calls", () => {
  it("retries GraphQL errors and returns the partial data at the end", async () => {
    const errors = [{ message: "no" }];
    const deps = fakeDeps({
      "POST /graphql": [ok({ data: { a: null }, errors }), ok({ data: { a: 1 } })],
    });
    assert.deepEqual(await graphql(deps, "t", "query", {}),
      { data: { a: 1 }, errors: [] });
    const failing = fakeDeps({ "POST /graphql": ok({ data: { a: null }, errors }) });
    assert.deepEqual(await graphql(failing, "t", "query", {}),
      { data: { a: null }, errors });
    assert.deepEqual(failing.waits, [1, 4, 9]);
  });

  it("reads an Issue with nothing on it", async () => {
    const deps = fakeDeps(
      { "GET /repos/o/r/issues/1": ok({ number: 1, title: "t" }) });
    assert.deepEqual(await issueIn(deps, "t", "o/r", 1), {
      number: 1,
      title: "t",
      url: "",
      open: false,
      labels: [],
      assignees: [],
      comments: 0,
      pullRequest: false,
    });
  });
});
