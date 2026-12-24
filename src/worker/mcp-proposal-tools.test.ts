// The MCP tools for projects and Proposals, run through the MCP endpoint against an
// installation object that is the Worker's own service over fakes.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import "./fake-cloudflare.test.ts";
import {
  account,
  call,
  harness,
  type Harness,
  rpc,
  signedIn,
} from "./fake-mcp.test.ts";
import { fakeWorker } from "./fake-worker.test.ts";
import {
  announceRoutes,
  app,
  lib,
  repoList,
  web,
} from "./proposal/fake-project.test.ts";

const { route } = await import("./routes.ts");
const { failure } = await import("./http.ts");

let logMock: ReturnType<typeof mock.method>;
beforeEach(() => {
  logMock = mock.method(console, "log", () => {});
});
afterEach(() => logMock.mock.restore());

interface ToolResult {
  content: Array<{ text: string }>;
  structuredContent: Record<string, unknown>;
  isError?: boolean;
}

type Tamper = (request: Request, answer: Response) => Promise<Response> | Response;

/**
 * `second` names an organization whose installation, 7, holds no project; `refusal` is
 * what that installation's object answers.
 */
async function started(
  second?: string,
  refusal: { code: string; message: string; unlisted?: string } =
    { code: "PROJECT_UNKNOWN", message: "There is no such project" },
) {
  const fake = fakeWorker({
    routes: {
      ...announceRoutes([app]),
      "GET /user": { status: 200, body: { id: 100, login: "ann" } },
      "GET /user/installations": {
        status: 200,
        body: { installations: [{ id: 42 }] },
      },
      "GET /user/installations/42/repositories":
        repoList([[app, "admin"], [lib, "admin"], [web, "read"]]),
    },
  });
  const object: { tamper?: Tamper } = {};
  const answer = async (request: Request) => {
    const kept = request.clone();
    let response: Response;
    try {
      response = await route(fake.service, request);
    } catch (error) {
      response = failure(error);
    }
    return object.tamper === undefined ? response : object.tamper(kept, response);
  };
  const listing = {
    status: 200,
    body: {
      total_count: 2,
      installations: [
        { id: 42, account },
        { id: 7, account: { id: 7, login: second, type: "Organization" } },
      ],
    },
  };
  const routes: Record<string, typeof listing> =
    second === undefined ? {} : { "GET /user/installations": listing };
  const h = harness(routes, {
    42: answer,
    7: () => Promise.resolve(Response.json(refusal,
      { status: refusal.code === "PROJECT_UNKNOWN" ? 404 : 403 })),
  });
  const { access } = await signedIn(h);
  return { h, access, object, fake };
}

async function tool(h: Harness, access: string, name: string, args: object = {}) {
  const answer = await rpc(h, access,
    call("tools/call", { name, arguments: args }));
  return await answer.json() as {
    result: ToolResult;
    error?: { code: number; message: string; data?: Record<string, string> };
  };
}

async function run(h: Harness, access: string, name: string, args?: object) {
  const { result } = await tool(h, access, name, args);
  assert.ok(!result.isError, result.content[0].text);
  return result.structuredContent;
}

async function refused(h: Harness, access: string, name: string, args?: object) {
  const { result } = await tool(h, access, name, args);
  assert.equal(result.isError, true);
  const found: Record<string, unknown> = { ...result.structuredContent };
  return { ...found, text: result.content[0].text } as
    Record<string, unknown> & { text: string };
}

/** A project of `app` whose Proposal has one section with two rules. */
async function seeded() {
  const fake = await started();
  const { h, access } = fake;
  const made = await run(h, access, "project_create",
    { name: "Plan", repo: app.name, yes: true });
  const project = (made.project as { id: string }).id;
  await run(h, access, "proposal_edit", {
    project,
    base: 0,
    yes: true,
    edits: [
      { kind: "addSection", number: 1, title: "Goals" },
      { kind: "addRule", section: 0, text: "Alpha." },
      { kind: "addRule", section: 0, text: "Beta." },
    ],
  });
  return { ...fake, project };
}

const stored = (fake: Awaited<ReturnType<typeof started>>) =>
  new Map(fake.fake.state.storage.data);

describe("project tools", () => {
  it("preview without writing, then write and read back", async () => {
    const fake = await started();
    const { h, access } = fake;
    const create = { name: "Plan", repo: app.name };
    const preview = await run(h, access, "project_create", create);
    assert.deepEqual(preview.project, { name: "Plan", repos: [app.name] });
    assert.deepEqual([...stored(fake).keys()].filter((k) => k.startsWith("proj")), []);
    const made = await run(h, access, "project_create", { ...create, yes: true });
    const { id: project } = made.project as { id: string };
    assert.deepEqual(made.project,
      { id: project, name: "Plan", repos: [app.name], latest: 0 });
    assert.deepEqual((await run(h, access, "projects")).projects, [made.project]);

    let before = stored(fake);
    const renamed = await run(h, access, "project_rename", { project, name: "New" });
    assert.equal((renamed.project as { name: string }).name, "New");
    const added = await run(h, access, "project_attach", { project, repo: lib.name });
    assert.deepEqual(added.repos, [app.name, lib.name]);
    assert.deepEqual(stored(fake), before);
    await run(h, access, "project_rename", { project, name: "New", yes: true });
    const attached = await run(h, access, "project_attach",
      { project, repo: lib.name, yes: true });
    assert.deepEqual(attached.repos, [app.name, lib.name]);
    // Attaching it again changes nothing.
    await run(h, access, "project_attach", { project, repo: lib.name, yes: true });

    before = stored(fake);
    const leaving = await run(h, access, "project_detach", { project, repo: lib.name });
    assert.deepEqual(leaving.repos, [app.name]);
    assert.match(leaving.preview as string, /acme\/lib is detached/);
    assert.deepEqual(stored(fake), before);
    const detach = { project, repo: lib.name, yes: true };
    assert.deepEqual((await run(h, access, "project_detach", detach)).repos,
      [app.name]);
    await run(h, access, "project_detach", detach);
  });

  it("refuses with the same code in a preview as in a write", async () => {
    const { h, access, project } = await seeded();
    const taken = { name: "x", repo: app.name };
    for (const args of [taken, { ...taken, yes: true }]) {
      const found = await refused(h, access, "project_create", args);
      assert.equal(found.code, "REPO_IN_PROJECT");
    }
    const last = await refused(h, access, "project_detach",
      { project, repo: app.name });
    assert.equal(last.code, "PROJECT_LAST_REPO");
    assert.equal("rule" in last, false);
    const admin = await refused(h, access, "project_attach",
      { project, repo: web.name });
    assert.equal(admin.code, "REPO_ADMIN_REQUIRED");
    const unknown = await refused(h, access, "proposal_read", { project: "none" });
    assert.equal(unknown.code, "PROJECT_UNKNOWN");
  });

  it("says why a repository that is not listed is refused", async () => {
    const { h, access, project } = await seeded();
    const other = "someone/else";
    const message = (repo: string, login: string) =>
      `${repo} is not among the repositories you can access through the Nibfin App ` +
      `on the account ${login}. The App must be installed on the repository on ` +
      "that account, and you must have access to it.";
    for (const [name, args] of [
      ["project_create", { name: "x", repo: other }],
      ["project_attach", { project, repo: other }],
      ["project_detach", { project, repo: other }],
    ] as const) {
      for (const confirmed of [{}, { yes: true }]) {
        const found = await refused(h, access, name, { ...args, ...confirmed });
        assert.equal(found.code, "REPO_ADMIN_REQUIRED");
        assert.equal(found.message, message(other, "ann"));
        assert.equal("unlisted" in found, false);
      }
    }
    const listed = await refused(h, access, "project_attach",
      { project, repo: web.name });
    assert.equal(listed.message, `You need admin access to ${web.name}`);

    const org = await started("Acme", {
      code: "REPO_ADMIN_REQUIRED", message: "not listed", unlisted: other,
    });
    const found = await refused(org.h, org.access, "project_create",
      { name: "x", repo: other, org: "acme" });
    assert.equal(found.message, message(other, "Acme"));
  });

  it("says in a preview that nothing will change", async () => {
    const { h, access, project } = await seeded();
    const attach = await run(h, access, "project_attach", { project, repo: app.name });
    assert.equal(attach.preview,
      `${app.name} is already in this project, so nothing will change.`);
    assert.deepEqual(attach.repos, [app.name]);
    const detach = await run(h, access, "project_detach", { project, repo: lib.name });
    assert.equal(detach.preview,
      `${lib.name} is not in this project, so nothing will change.`);
    assert.deepEqual(detach.repos, [app.name]);
  });

  it("keeps the object's answer when it sends neither new field", async () => {
    const { h, access, object, project } = await seeded();
    object.tamper = async (_, answer) => {
      const body = await answer.json() as Record<string, unknown>;
      delete body.unlisted;
      delete body.unchanged;
      return Response.json(body, { status: answer.status });
    };
    const found = await refused(h, access, "project_attach",
      { project, repo: "someone/else" });
    assert.equal(found.code, "REPO_ADMIN_REQUIRED");
    assert.match(found.message as string, /in this installation$/);
    const preview = await run(h, access, "project_attach", { project, repo: app.name });
    assert.match(preview.preview as string, /after acme\/app is attached/);
  });

  it("names the account it looked on for an unknown project", async () => {
    const { h, access } = await started("Acme");
    for (const [args, login] of [[{}, "ann"], [{ org: "ACME" }, "Acme"]] as const) {
      const found = await refused(h, access, "proposal_read",
        { project: "none", ...args });
      assert.equal(found.code, "PROJECT_UNKNOWN");
      assert.equal(found.message,
        `There is no project with this id on the account ${login}, or you can ` +
        "read none of its repositories. A project of another account needs that " +
        "account as `org`; `projects` with that `org` lists the ids.");
      assert.equal(found.text, `PROJECT_UNKNOWN: ${String(found.message)}`);
    }
  });

  it("reports a change that does not read back", async () => {
    const { h, access, object, project } = await seeded();
    let projects: object[] = [];
    object.tamper = (request, answer) =>
      request.method === "GET" ? Response.json({ projects }) : answer;
    const args = { project, name: "Other", yes: true };
    const gone = await refused(h, access, "project_rename", args);
    assert.equal(gone.code, "PROJECT_NOT_CONFIRMED");
    projects = [{ id: project, name: "Plan", repos: [], latest: 1 }];
    const same = await refused(h, access, "project_rename", args);
    assert.match(same.text, /^PROJECT_NOT_CONFIRMED: .*without the change/);
  });
});

describe("Proposal tools", () => {
  it("announces a written version, and nothing for a preview", async () => {
    const fake = await seeded();
    const { h, access, project } = fake;
    const { state, deps } = fake.fake;
    const events = () =>
      deps.calls.filter(({ url }) => url === `/repos/${app.name}/dispatches`)
        .map(({ body }) =>
          (body as { client_payload: { version: number } }).client_payload.version);
    await state.idle();
    assert.deepEqual(events(), [1]);
    const edits = [{ kind: "editRule", id: "R1.1", text: "Gamma." }];
    await run(h, access, "proposal_edit", { project, base: 1, edits });
    await state.idle();
    assert.deepEqual(events(), [1]);
    await run(h, access, "proposal_edit", { project, base: 1, edits, yes: true });
    await state.idle();
    assert.deepEqual(events(), [1, 2]);
  });

  it("preview a batch, write it and show the versions and difference", async () => {
    const fake = await seeded();
    const { h, access, project } = fake;
    const edits = [
      { kind: "editRule", id: "R1.1", text: "Gamma." },
      { kind: "deleteRule", id: "R1.2" },
      { kind: "addRule", section: 0, text: "Delta." },
      { kind: "addRecord", section: 0, block: { kind: "text", text: "Why." } },
    ];
    const before = stored(fake);
    const preview = await run(h, access, "proposal_edit",
      { project, base: 1, edits });
    assert.deepEqual(
      [preview.base, preview.added, preview.changed, preview.deleted, preview.sections],
      [1, ["R1.3"], ["R1.1"], ["R1.2"], [1]]);
    assert.equal((preview.rules as unknown[]).length, 3);
    assert.deepEqual(stored(fake), before);

    const written = await run(h, access, "proposal_edit",
      { project, base: 1, edits, yes: true });
    assert.deepEqual([written.state, written.version], ["written", 2]);
    assert.deepEqual(written.rules, preview.rules);

    const listed = await run(h, access, "proposal_versions", { project, from: 2 });
    assert.equal((listed.versions as Array<{ n: number }>)[0].n, 2);
    const diff = await run(h, access, "proposal_diff", { project, from: 1, to: 2 });
    assert.deepEqual(diff.added, ["R1.3"]);
    assert.equal(diff.texts_complete, true);
    assert.deepEqual((diff.texts as object[])[1],
      { id: "R1.1", before: "Alpha.", after: "Gamma." });

    const read = await run(h, access, "proposal_read", { project });
    assert.equal(read.version, 2);
    assert.equal((read.sections as Array<{ position: number }>)[0].position, 0);
    const chosen = await run(h, access, "proposal_read",
      { project, sections: [1, { position: 5 }] });
    assert.deepEqual(chosen.missing, [{ position: 5 }]);
    const byId = await run(h, access, "proposal_read",
      { project, ids: ["R1.2", "R9.9"], version: 1 });
    assert.deepEqual(byId.rules,
      [{ id: "R1.2", section: 1, text: "Beta.", deleted: false }]);
    assert.deepEqual(byId.missing, ["R9.9"]);
    const found = await run(h, access, "proposal_search", { project, query: "BETA" });
    assert.deepEqual(found.matches,
      [{ id: "R1.2", section: 1, text: "Beta.", deleted: true }]);
    const exported = await run(h, access, "proposal_export", { project });
    assert.equal(exported.markdown, "## 1. Goals\n\n- R1.1 Gamma.\n" +
      "- R1.2 (deleted) Beta.\n- R1.3 Delta.\n\n<details>\n" +
      "<summary>Records</summary>\n\nWhy.\n\n</details>\n");
  });

  it("lists every reason of a refused batch and writes nothing", async () => {
    const fake = await seeded();
    const { h, access, project } = fake;
    const before = stored(fake);
    const edits = [{ kind: "oops", section: 0 }, { kind: "editRule", id: "R1.9" }];
    for (const yes of [false, true]) {
      const found = await refused(h, access, "proposal_edit",
        { project, base: 1, edits, yes });
      assert.equal(found.code, "PROPOSAL_INVALID");
      assert.equal("rule" in found, false);
      assert.equal((found.reasons as string[]).length, 2);
      assert.match(found.text,
        /^PROPOSAL_INVALID: .*\nedit 1: an edit is one of .*\nedit 2: the text/);
    }
    const stale = await refused(h, access, "proposal_edit",
      { project, base: 0, edits: [{ kind: "deleteRule", id: "R1.1" }], yes: true });
    assert.equal(stale.code, "PROPOSAL_VERSION_CONFLICT");
    assert.deepEqual(stored(fake), before);
  });

  it("reports a version that does not read back", async () => {
    const { h, access, object, project } = await seeded();
    object.tamper = (request, answer) =>
      new URL(request.url).pathname.endsWith("/versions")
        ? Response.json({ versions: [] })
        : answer;
    const found = await refused(h, access, "proposal_edit",
      { project, base: 1, edits: [{ kind: "deleteRule", id: "R1.1" }], yes: true });
    assert.equal(found.code, "PROPOSAL_NOT_CONFIRMED");
  });

  it("keeps the pages of one read on one version", async () => {
    const { h, access, project } = await seeded();
    const text = "z".repeat(15_000);
    const edits = Array.from({ length: 4 },
      () => ({ kind: "addRule", section: 0, text }));
    await run(h, access, "proposal_edit", { project, base: 1, edits, yes: true });
    const first = await run(h, access, "proposal_export", { project });
    const whole = await run(h, access, "proposal_read", { project });
    assert.ok(whole.next !== undefined);
    await run(h, access, "proposal_edit",
      { project, base: 2, edits: [edits[0]], yes: true });
    let markdown = first.markdown as string;
    for (let next = first.next; next !== undefined;) {
      const slice = await run(h, access, "proposal_export", { project, cursor: next });
      assert.equal(slice.version, 2);
      markdown += slice.markdown as string;
      next = slice.next;
    }
    assert.equal(markdown.match(/^- R1\./gm)!.length, 6);
    const rest = await run(h, access, "proposal_read",
      { project, cursor: whole.next });
    assert.equal(rest.version, 2);
    const wrong = await refused(h, access, "proposal_read",
      { project, cursor: whole.next, version: 1 });
    assert.equal(wrong.code, "CURSOR_INVALID");
  });

  it("follows the cursor of a read by ids and of a search", async () => {
    const { h, access, project } = await seeded();
    const edits = Array.from({ length: 101 }, (_, i) =>
      ({ kind: "addRule", section: 0, text: `Many ${i}` }));
    await run(h, access, "proposal_edit",
      { project, base: 1, edits: edits.slice(0, 100), yes: true });
    await run(h, access, "proposal_edit",
      { project, base: 2, edits: edits.slice(100), yes: true });
    const search = { project, query: "many" };
    const first = await run(h, access, "proposal_search", search);
    assert.equal((first.matches as unknown[]).length, 100);
    const rest = await run(h, access, "proposal_search",
      { ...search, cursor: first.next });
    assert.equal((rest.matches as unknown[]).length, 1);
    // Four rules of 15 000 bytes do not fit one page.
    const ids = ["R1.1", "R1.2", "R1.3", "R1.4"];
    const long = ids.map((id) => ({ kind: "editRule", id, text: "z".repeat(15_000) }));
    await run(h, access, "proposal_edit",
      { project, base: 3, edits: long, yes: true });
    for (const chosen of [{ ids }, { sections: [1] }]) {
      const page = await run(h, access, "proposal_read", { project, ...chosen });
      assert.ok(page.next !== undefined);
      const after = await run(h, access, "proposal_read",
        { project, ...chosen, cursor: page.next });
      assert.equal(after.version, page.version);
      for (const other of [{}, { ids: ["R1.2"] }, { sections: [2] }]) {
        const wrong = await refused(h, access, "proposal_read",
          { project, ...other, cursor: page.next });
        assert.equal(wrong.code, "CURSOR_INVALID");
      }
    }
  });

  it("reports a used up quota with its reset time", async () => {
    const { h, access, object, project } = await seeded();
    object.tamper = () => failure(
      new Error("Exceeded allowed rows read in Durable Objects free tier."));
    const { error } = await tool(h, access, "proposal_read", { project });
    assert.equal(error!.data!.code, "CLOUDFLARE_QUOTA_EXCEEDED");
    assert.ok(error!.data!.reset_at);
  });

  it("holds the arguments to the schema and the message to its cap", async () => {
    const { h, access } = await started();
    for (const [name, args] of [
      ["proposal_edit", { project: "p", base: -1, edits: [] }],
      ["proposal_edit", { project: "p", base: 1.5, edits: [] }],
      ["proposal_edit", { project: "p", base: 1, edits: {} }],
      ["proposal_edit", { project: "p", base: 1, edits: Array(101).fill({}) }],
      ["proposal_read", { project: ".." }],
    ] as const) {
      const { error } = await tool(h, access, name, args);
      assert.equal(error!.code, -32602, JSON.stringify(args));
    }
    const large = await tool(h, access, "projects", { org: "x".repeat(70_000) });
    assert.match(large.error!.message, /64 KiB/);
  });
});

describe("the impact of an edit", () => {
  const add = [{ kind: "addRule", section: 0, text: "Gamma." }];
  const answer = (rules: string[], repos: string[], reason = "Follows the rule.") =>
    ({ rules, repos, change: true, reason });

  /** The seeded project with the second repository `lib` attached. */
  async function twoRepos() {
    const fake = await seeded();
    const { h, access, project } = fake;
    await run(h, access, "project_attach", { project, repo: lib.name, yes: true });
    return fake;
  }

  it("previews missing pairs, refuses a write, then stores and reads it", async () => {
    const fake = await twoRepos();
    const { h, access, project } = fake;
    const preview = await run(h, access, "proposal_edit",
      { project, base: 1, edits: add });
    assert.deepEqual(preview.impact, {
      needed: true,
      rules: ["R1.3"],
      repos: [app.name, lib.name],
      given: [],
      missing: [{ rules: ["R1.3"], repos: [app.name, lib.name] }],
      problems: [],
      complete: false,
    });
    assert.match(preview.preview as string, /cannot be written yet/);
    const before = stored(fake);
    const refusal = await refused(h, access, "proposal_edit",
      { project, base: 1, edits: add, yes: true });
    assert.deepEqual(refusal.reasons, ["R1.3 has no answer for acme/app, acme/lib"]);
    assert.deepEqual(stored(fake), before);

    const impact = [answer(["R1.3"], [app.name]), answer(["R1.3"], [lib.name], "None.")];
    const ready = await run(h, access, "proposal_edit",
      { project, base: 1, edits: add, impact });
    assert.equal((ready.impact as { complete: boolean }).complete, true);
    assert.match(ready.preview as string, /written as one new version/);
    const written = await run(h, access, "proposal_edit",
      { project, base: 1, edits: add, impact, yes: true });
    assert.deepEqual(written.impact, {
      repos: [{ id: app.id, name: app.name }, { id: lib.id, name: lib.name }],
      entries: impact,
    });

    const listed = await run(h, access, "proposal_versions", { project });
    assert.deepEqual((listed.versions as Array<{ impact: string }>)
      .map((version) => version.impact), ["not_needed", "recorded"]);
    const read = await run(h, access, "proposal_versions", { project, version: 2 });
    assert.deepEqual([read.version, read.impact, read.entries], [2, "recorded", impact]);
    const first = await run(h, access, "proposal_versions", { project, version: 1 });
    assert.deepEqual([first.impact, "entries" in first], ["not_needed", false]);
  });

  it("reads a large impact in pages and reads it back whole", async () => {
    const { h, access, project } = await twoRepos();
    const edits = ["a", "b", "c"].map((text) => ({ kind: "addRule", section: 0, text }));
    const impact = ["R1.3", "R1.4", "R1.5"].map((rule) =>
      answer([rule], [app.name, lib.name], "r".repeat(18_000)));
    const written = await run(h, access, "proposal_edit",
      { project, base: 1, edits, impact, yes: true });
    assert.equal((written.impact as { entries: unknown[] }).entries.length, 3);
    const first = await run(h, access, "proposal_versions", { project, version: 2 });
    assert.ok(first.next !== undefined);
    const rest = await run(h, access, "proposal_versions",
      { project, cursor: first.next });
    const pages = [first, rest].map((one) => (one.entries as unknown[]).length);
    assert.equal(pages[0] + pages[1], 3);
  });

  it("reports an impact that does not read back", async () => {
    const { h, access, object, project } = await twoRepos();
    object.tamper = async (request, answered) => {
      const body = await request.json() as { version?: number };
      return new URL(request.url).pathname.endsWith("/versions") &&
        body.version !== undefined
        ? Response.json({ version: 2, impact: "recorded" })
        : answered;
    };
    const impact = [answer(["R1.3"], [app.name, lib.name])];
    const found = await refused(h, access, "proposal_edit",
      { project, base: 1, edits: add, impact, yes: true });
    assert.equal(found.code, "PROPOSAL_NOT_CONFIRMED");
  });
});

describe("project routes", () => {
  it("check what they are asked", async () => {
    const { fake, project } = await seeded();
    const ask = async (method: string, path: string, body?: string) => {
      const request = new Request(`https://w.example/installations/42${path}`,
        { method, body, headers: { authorization: "Bearer ghu_x" } });
      const answer = await route(fake.service, request).catch(failure);
      return ((await answer.json()) as { code?: string }).code;
    };
    const base = `/projects/${project}`;
    for (const [method, path] of [
      ["PUT", "/projects"],
      ["GET", "/projects/x"],
      ["GET", `${base}/read`],
      ["POST", `${base}/constructor`],
      ["POST", `${base}/repos`],
    ]) {
      assert.equal(await ask(method, path), "NOT_FOUND", path);
    }
    const large = " ".repeat(64 * 1024 + 1);
    assert.equal(await ask("POST", `${base}/read`, large), "BODY_TOO_LARGE");
    assert.equal(await ask("POST", `${base}/read`, "["), "BODY_INVALID");
    assert.equal(await ask("POST", `${base}/read`, "[]"), "BODY_INVALID");
    assert.equal(await ask("POST", `${base}/read`), undefined);
    for (const [action, body] of [
      ["read", { ids: [], sections: [] }],
      ["read", { ids: [1] }],
      ["read", { sections: ["1"] }],
      ["read", { sections: 1 }],
      ["search", {}],
      ["search", { query: "" }],
      ["diff", { from: -1, to: 1 }],
      ["diff", { from: "0", to: 1 }],
      ["edits", { base: 1.5, edits: [] }],
      ["edits", { base: 1, edits: [], impact: {} }],
      ["versions", { version: 1, from: 1 }],
    ] as const) {
      assert.equal(await ask("POST", `${base}/${action}`, JSON.stringify(body)),
        "ARGUMENT_INVALID", JSON.stringify(body));
    }
  });
});

describe("POST /repos", () => {
  it("answers the registrations with what was asked about rules", async () => {
    const { fake } = await seeded();
    const ask = async (body: object) => {
      const request = new Request("https://w.example/installations/42/repos", {
        method: "POST",
        body: JSON.stringify(body),
        headers: { authorization: "Bearer ghu_x" },
      });
      const answer = await route(fake.service, request).catch(failure);
      return await answer.json() as { code?: string };
    };
    assert.deepEqual(await ask({ rules: [{ repo: app.id, ids: ["R1.1"] }] }), {
      repos: [],
      proposals: [
        { repo: app.id, version: 1, rules: [{ id: "R1.1", deleted: false }] },
      ],
    });
    for (const rules of [undefined, [{ repo: "1", ids: [] }], [{ repo: 1 }],
      [{ repo: 1, ids: [1] }]]) {
      assert.equal((await ask({ rules })).code, "ARGUMENT_INVALID");
    }
  });
});
