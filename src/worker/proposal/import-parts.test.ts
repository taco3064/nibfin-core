// An import sent in parts (Proposal R14.12): through the MCP tool and through the
// routes it calls, what a refused part leaves behind, and when the staging is deleted.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import "../fake-cloudflare.test.ts";
import { webhook } from "../drive-worker.test.ts";
import { call, harness, rpc, signedIn } from "../fake-mcp.test.ts";
import { fakeWorker, installationId } from "../fake-worker.test.ts";
import {
  type Access,
  app,
  fakeProjects,
  lib,
  repoList,
} from "./fake-project.test.ts";
import { limits } from "./model.ts";

const { projectRoute } = await import("./routes.ts");
const { route } = await import("../routes.ts");
const { failure } = await import("../http.ts");
const {
  applyEdits,
  attachRepo,
  createProject,
  exportMarkdown,
  importMarkdown,
  listVersions,
  readProposal,
} = await import("./index.ts");

let logMock: ReturnType<typeof mock.method>;
beforeEach(() => {
  logMock = mock.method(console, "log", () => {});
});
afterEach(() => logMock.mock.restore());

const fixture = readFileSync(new URL("import-fixture.md", import.meta.url), "utf8");
const hashOf = (text: string) => createHash("sha256").update(text).digest("hex");

/** `text` cut at line ends into `count` parts. */
function split(text: string, count: number): string[] {
  const lines = text.split(/(?<=\n)/);
  const size = Math.ceil(lines.length / count);
  return Array.from({ length: count },
    (_, i) => lines.slice(i * size, (i + 1) * size).join(""));
}

const [one, two, three] = split(fixture, 3);

type Json = Record<string, unknown>;

/** An empty project of `app`, and the requests of its users to the routes. */
async function started() {
  const fake = fakeProjects();
  const { owner, as, state } = fake;
  const { id } = await createProject(owner, "Plan", app.name);
  const ask = async (
    method: string,
    path: string,
    body?: BodyInit,
    context = owner,
  ): Promise<Json & { status: number }> => {
    const url = `https://w.example/projects/${id}/${path}`;
    const request = new Request(url,
      { method, body, duplex: "half" } as RequestInit);
    try {
      const answer = await projectRoute(context, request, new URL(url).pathname);
      return { status: answer === undefined ? 404 : 200, ...answer };
    } catch (error) {
      const answer = failure(error);
      return { status: answer.status, ...await answer.json() as Json };
    }
  };
  const put = (n: number, of: number, body?: BodyInit, context = owner) =>
    ask("PUT", `import/parts/${n}?of=${of}`, body, context);
  const commit = (sha256: string, context = owner, query = "") =>
    ask("POST", `import?staged=${sha256}${query}`, undefined, context);
  const user = (login: string, access: Access) => as(login, [[app, access]]);
  const stored = () => new Map(state.storage.data);
  const staged = () => [...state.storage.data.keys()]
    .filter((key) => /^(ppart|pstage):/.test(key)).sort();
  return { ...fake, id, ask, put, commit, user, stored, staged };
}

describe("an import in parts", () => {
  it("counts each part, previews with the last and imports the file", async () => {
    const { put, commit, stored, staged, owner, id } = await started();
    const before = stored();
    const first = await put(1, 3, one);
    assert.deepEqual(first, {
      status: 200,
      part: 1,
      of: 3,
      bytes: Buffer.byteLength(one),
      lines: one.split("\n").length - 1,
      total_bytes: Buffer.byteLength(one),
      total_lines: one.split("\n").length - 1,
    });
    const second = await put(2, 3, two);
    assert.equal(second.total_bytes, Buffer.byteLength(one + two));
    const last = await put(3, 3, three);
    assert.equal(last.total_bytes, Buffer.byteLength(fixture));
    assert.equal(last.total_lines, fixture.split("\n").length - 1);
    assert.equal(last.sha256, hashOf(fixture));
    assert.deepEqual(
      [last.latest, last.sections, last.rules, last.deleted], [0, 5, 8, 2]);
    assert.equal((last.added as string[]).length, 8);
    // Nothing of the project changed: only the staging is new.
    const rest = stored();
    for (const key of staged()) {
      rest.delete(key);
    }
    assert.deepEqual(rest, before);

    const imported = await commit(hashOf(fixture));
    assert.equal(imported.matches, true);
    assert.deepEqual((imported.version as { n: number }).n, 1);
    assert.equal(exportMarkdown(await readProposal(owner, id)), fixture);
    assert.deepEqual(staged(), []);
    assert.equal((await commit(hashOf(fixture))).code, "PROJECT_NOT_EMPTY");
    const late = await put(1, 3, one);
    assert.deepEqual([late.status, late.code], [409, "PROJECT_NOT_EMPTY"]);
    assert.match(late.message as string, /latest version is 1;/);
  });

  it("takes a file of one part, and announces the version", async () => {
    const { put, commit, pending } = await started();
    assert.equal((await put(1, 1, fixture)).sha256, hashOf(fixture));
    const count = pending.length;
    assert.equal((await commit(hashOf(fixture))).matches, true);
    assert.equal(pending.length, count + 1);
    await Promise.all(pending);
  });

  it("lists every reason of an invalid file, and keeps its parts", async () => {
    const { put, commit, staged } = await started();
    const bad = "## 1. A\n\n- R2.1 elsewhere\n";
    await put(1, 2, "## 1. A\n\n");
    const refused = await put(2, 2, "- R2.1 elsewhere\n");
    assert.deepEqual([refused.status, refused.code], [422, "PROPOSAL_INVALID"]);
    assert.match((refused.reasons as string[])[0], /^line 3: rule R2\.1/);
    assert.deepEqual([refused.part, refused.of, refused.total_bytes, refused.sha256],
      [2, 2, bad.length, hashOf(bad)]);
    assert.equal(staged().length, 3);
    assert.equal((await commit(hashOf(bad))).code, "PROPOSAL_INVALID");
    // A corrected file starts again from part 1, and nothing of the old one is left.
    await put(1, 1, fixture);
    assert.equal(staged().length, 2);
  });

  it("refuses a part that does not follow, changing nothing", async () => {
    const { put, user, stored } = await started();
    const refusal = async (
      answer: ReturnType<typeof put>,
      status: number,
      code: string,
    ) => {
      const before = stored();
      const found = await answer;
      assert.deepEqual([found.status, found.code], [status, code]);
      assert.deepEqual(stored(), before);
      return found;
    };
    await refusal(put(2, 3, two), 409, "IMPORT_NOT_STAGED");
    await put(1, 3, one);
    await put(2, 3, two);
    for (const [n, of] of [[2, 3], [1 + 3, 4], [3, 4]]) {
      const found = await refusal(put(n, of, three), 409, "IMPORT_PART_OUT_OF_ORDER");
      assert.deepEqual(
        [found.received, found.of, found.total_bytes],
        [2, 3, Buffer.byteLength(one + two)]);
      assert.equal(found.total_lines, (one + two).split("\n").length - 1);
    }
    await refusal(put(3, 3, three, user("bobby", "write")),
      409, "IMPORT_STAGED_BY_ANOTHER");
    await refusal(put(3, 3, three, user("eve", "read")),
      403, "PROJECT_WRITE_DENIED");
    await refusal(put(1, 3, one, user("eve", "read")), 403, "PROJECT_WRITE_DENIED");
  });

  it("refuses a part that is no text of 1 to 32 KiB ending a line", async () => {
    const { put, stored } = await started();
    const before = stored();
    const large = `${"x".repeat(limits.partBytes)}\n`;
    for (const body of [undefined, "", "no newline", large,
      new Uint8Array([0xff, 10])]) {
      const found = await put(1, 2, body);
      assert.deepEqual([found.status, found.code], [422, "IMPORT_PART_INVALID"]);
    }
    assert.deepEqual(stored(), before);
    const largest = `${"x".repeat(limits.partBytes - 1)}\n`;
    assert.equal((await put(1, 2, largest)).bytes, limits.partBytes);
  });

  it("refuses a total over 1 MiB, keeping the parts before", async () => {
    const { put, stored } = await started();
    const part = `${"x".repeat(limits.partBytes - 1)}\n`;
    const most = limits.exportBytes / limits.partBytes;
    for (let n = 1; n <= most; n += 1) {
      assert.equal((await put(n, most + 1, part)).status, 200);
    }
    const before = stored();
    const found = await put(most + 1, most + 1, "x\n");
    assert.deepEqual([found.status, found.code], [422, "PROPOSAL_INVALID"]);
    assert.match((found.reasons as string[])[0], /larger than the 1048576 byte/);
    assert.deepEqual(stored(), before);
  });

  it("checks the part's number, the total and the hash", async () => {
    const { ask, commit, stored } = await started();
    const before = stored();
    for (const path of ["1", "1?of=0", "1?of=65", "1?of=x", "0?of=2", "3?of=2",
      "01?of=2", "x?of=2"]) {
      const found = await ask("PUT", `import/parts/${path}`, "a\n");
      assert.deepEqual([found.status, found.code], [400, "ARGUMENT_INVALID"], path);
    }
    for (const found of [await commit("ab"), await commit(hashOf("a"), undefined,
      "&check=1")]) {
      assert.deepEqual([found.status, found.code], [400, "ARGUMENT_INVALID"]);
    }
    assert.equal((await ask("POST", "import/parts/1?of=2", "a\n")).status, 404);
    assert.deepEqual(stored(), before);
  });

  it("imports only the complete staging with that hash", async () => {
    const { put, commit, user, stored, owner, id } = await started();
    const refusal = async (hash: string, code: string, context = owner) => {
      const before = stored();
      assert.equal((await commit(hash, context)).code, code);
      assert.deepEqual(stored(), before);
    };
    await refusal(hashOf(fixture), "IMPORT_NOT_STAGED");
    await put(1, 3, one);
    await refusal(hashOf(one), "IMPORT_STAGING_CHANGED");
    await put(2, 3, two);
    await put(3, 3, three);
    await refusal(hashOf(one), "IMPORT_STAGING_CHANGED");
    await refusal(hashOf(fixture), "PROJECT_WRITE_DENIED", user("eve", "read"));
    // Another writer may import it, and is its editor.
    const answer = await commit(hashOf(fixture), user("bobby", "write"));
    assert.equal((answer.version as { by: { login: string } }).by.login, "bobby");
    assert.equal((await listVersions(owner, id)).versions.length, 1);
  });

  it("is replaced by part 1, whoever sends it", async () => {
    const { put, user, staged, id } = await started();
    await put(1, 3, one);
    await put(2, 3, two);
    await put(1, 2, one, user("bobby", "write"));
    assert.deepEqual(staged(), [`ppart:${id}:1`, `pstage:${id}`]);
  });
});

describe("the staging", () => {
  it("is not written back after the installation's removal", async () => {
    const { put, owner, state, installation } = await started();
    const real = owner.deps.fetch;
    owner.deps.fetch = async (input, init) => {
      const answer = await real(input, init);
      if (new URL(input as string).pathname.endsWith("/repositories")) {
        await installation.remove();
      }
      return answer;
    };
    assert.equal((await put(1, 2, one)).code, "INSTALLATION_UNKNOWN");
    assert.deepEqual([...state.storage.data.keys()], []);
  });

  it("says so when the removal overtakes the last part", async () => {
    // The removal comes before the parts are read back, or after it.
    for (const late of [false, true]) {
      const { put, owner, installation } = await started();
      await put(1, 2, one);
      const { storage } = owner;
      const get = storage.get.bind(storage);
      storage.get = async <T>(key: string) => {
        if (!late && key.startsWith("ppart:")) {
          await installation.remove();
        }
        const value = await get<T>(key);
        if (late && key.startsWith("ppart:") && key.endsWith(":2")) {
          await installation.remove();
        }
        return value;
      };
      const found = await put(2, 2, two);
      assert.deepEqual([found.status, found.code], [404, "INSTALLATION_UNKNOWN"]);
    }
  });

  it("is deleted with version 1, however it is written", async () => {
    for (const writes of [
      (context: ReturnType<typeof fakeProjects>["owner"], id: string) =>
        importMarkdown(context, id, 0, fixture),
      (context: ReturnType<typeof fakeProjects>["owner"], id: string) =>
        applyEdits(context, id, 0, [{ kind: "addSection", number: 1, title: "A" }]),
    ]) {
      const { put, staged, owner, id } = await started();
      await put(1, 3, one);
      await put(2, 3, two);
      await writes(owner, id);
      assert.deepEqual(staged(), []);
    }
  });

  it("goes when the project's last repository leaves the installation", async () => {
    const { put, staged, owner, id, state } = await started();
    await attachRepo(owner, id, lib.name);
    await put(1, 3, one);
    await put(2, 3, two);
    const w = fakeWorker();
    for (const [key, value] of state.storage.data) {
      w.state.storage.data.set(key, value);
    }
    const left = () => [...w.state.storage.data.keys()]
      .filter((key) => /^(ppart|pstage):/.test(key));
    const removed = (repo: { id: number; name: string }) => webhook(w,
      "installation_repositories", {
        action: "removed",
        repositories_removed: [{ id: repo.id, full_name: repo.name }],
      });
    await removed(lib);
    assert.deepEqual(left().sort(), staged());
    await removed(app);
    assert.deepEqual(left(), []);
  });
});

interface ToolResult {
  content: Array<{ text: string }>;
  structuredContent: Json;
  isError?: boolean;
}

/** A signed-in MCP client of an installation with one empty project. */
async function client() {
  const fake = fakeWorker({
    routes: {
      "GET /user": { status: 200, body: { id: 100, login: "ann" } },
      "GET /user/installations": {
        status: 200,
        body: { installations: [{ id: installationId }] },
      },
      [`GET /user/installations/${installationId}/repositories`]:
        repoList([[app, "admin"]]),
    },
  });
  const object = async (asked: Request) => {
    try {
      return await route(fake.service, asked);
    } catch (error) {
      return failure(error);
    }
  };
  const h = harness({}, { [installationId]: object });
  const { access } = await signedIn(h);
  const request = async (name: string, args: object) => {
    const answer = await rpc(h, access,
      call("tools/call", { name, arguments: args }));
    return await answer.json() as {
      result: ToolResult;
      error?: { code: number; message: string };
    };
  };
  const made = await request("project_create",
    { name: "Plan", repo: app.name, yes: true });
  const { id: project } = made.result.structuredContent.project as { id: string };
  const tool = (args: object) =>
    request("import_proposal", { project, ...args });
  return { tool, project };
}

describe("import_proposal in parts", () => {
  it("stages each part and imports the file of the confirmed hash", async () => {
    const { tool, project } = await client();
    const early = (await tool({ markdown: one, part: 1, of: 3 })).result;
    assert.equal(early.structuredContent.project, project);
    assert.equal(early.structuredContent.bytes, Buffer.byteLength(one));
    assert.match(early.structuredContent.preview as string, /unchanged/);
    await tool({ markdown: two, part: 2, of: 3 });
    const last = (await tool({ markdown: three, part: 3, of: 3 })).result;
    assert.equal(last.structuredContent.sha256, hashOf(fixture));
    assert.equal(last.structuredContent.rules, 8);
    assert.match(last.structuredContent.preview as string, /version 1.*`sha256`/s);
    const done = (await tool({ sha256: hashOf(fixture), yes: true })).result;
    assert.deepEqual(
      [done.structuredContent.state, done.structuredContent.matches],
      ["imported", true]);
  });

  it("refuses parts and staged imports with an import code", async () => {
    const { tool } = await client();
    for (const args of [
      { markdown: "a", part: 1, of: 2 },
      { markdown: "a\n", part: 2, of: 2 },
      { sha256: hashOf("a"), yes: true },
    ]) {
      const { result } = await tool(args);
      assert.equal(result.isError, true);
      assert.match(result.structuredContent.code as string, /^IMPORT_/);
      assert.equal("rule" in result.structuredContent, false);
    }
  });

  it("names the argument that does not fit its form", async () => {
    const { tool } = await client();
    const sha256 = hashOf("a");
    for (const [args, name] of [
      [{}, "markdown"],
      [{ yes: true }, "markdown"],
      [{ part: 1, of: 2 }, "markdown"],
      [{ markdown: "a\n", part: 1 }, "of"],
      [{ markdown: "a\n", of: 2 }, "part"],
      [{ markdown: "a\n", part: 3, of: 2 }, "part"],
      [{ markdown: "a\n", part: 1, of: 2, yes: true }, "yes"],
      [{ markdown: "a\n", part: 0, of: 2 }, "part"],
      [{ markdown: "a\n", part: 1, of: 65 }, "of"],
      [{ sha256 }, "yes"],
      [{ sha256, yes: false }, "yes"],
      [{ sha256, yes: true, markdown: "a\n" }, "sha256"],
      [{ sha256, yes: true, part: 1 }, "part"],
      [{ sha256, yes: true, of: 1 }, "of"],
      [{ sha256: "A".repeat(64), yes: true }, "sha256"],
    ] as const) {
      const { error } = await tool(args);
      assert.deepEqual([error?.code, error?.message],
        [-32602, `Invalid argument: ${name}`], JSON.stringify(args));
    }
  });
});
