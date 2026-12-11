// Importing a Proposal through the MCP tool `import_proposal` and the route it calls:
// ids and bytes are kept, and a file that cannot be kept whole writes nothing.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import "../fake-cloudflare.test.ts";
import {
  call,
  harness,
  rpc,
  signedIn,
} from "../fake-mcp.test.ts";
import { appConfig, fakeWorker, installationId } from "../fake-worker.test.ts";
import { type Access, announceRoutes, app, repoList } from "./fake-project.test.ts";
import { limits } from "./model.ts";

const { route } = await import("../routes.ts");
const { failure } = await import("../http.ts");
const {
  applyEdits,
  createProject,
  exportMarkdown,
  listVersions,
  readProposal,
} = await import("./index.ts");

let logMock: ReturnType<typeof mock.method>;
beforeEach(() => {
  logMock = mock.method(console, "log", () => {});
});
afterEach(() => logMock.mock.restore());

const fixture = readFileSync(new URL("import-fixture.md", import.meta.url), "utf8");

const listPath = `GET /user/installations/${installationId}/repositories`;

interface ToolResult {
  content: Array<{ text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

/** An installation with one empty project, and a signed-in MCP client of it. */
async function started(access: Access = "write") {
  const fake = fakeWorker({
    routes: {
      "GET /user": { status: 200, body: { id: 100, login: "ann" } },
      "GET /user/installations": {
        status: 200,
        body: { installations: [{ id: installationId }] },
      },
      [listPath]: repoList([[app, "admin"]]),
    },
  });
  const context = {
    storage: fake.storage,
    deps: fake.deps,
    installation: installationId,
    token: "ghu_ann",
    config: appConfig,
    later: () => {},
    requests: { used: 0 },
  };
  const { id } = await createProject(context, "Plan", app.name);
  // The project is made by an admin; the import then has only `access`.
  const granted = fakeWorker({
    routes: {
      ...announceRoutes([app]),
      "GET /user": { status: 200, body: { id: 100, login: "ann" } },
      "GET /user/installations": {
        status: 200,
        body: { installations: [{ id: installationId }] },
      },
      [listPath]: repoList([[app, access]]),
    },
  });
  Object.assign(fake.deps, { fetch: granted.deps.fetch });
  const object = async (asked: Request) => {
    try {
      return await route(fake.service, asked);
    } catch (error) {
      return failure(error);
    }
  };
  const h = harness({}, { [installationId]: object });
  const { access: token } = await signedIn(h);
  const tool = async (args: object, escape = false) => {
    let message = JSON.stringify(call("tools/call",
      { name: "import_proposal", arguments: { project: id, ...args } }));
    if (escape) {
      message = message.replace(/[^\x20-\x7e]/g,
        (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
    }
    const answer = await rpc(h, token, message);
    return await answer.json() as {
      result: ToolResult;
      error?: { code: number; message: string };
    };
  };
  const url =
    `https://worker.example/installations/${installationId}/projects/${id}/import`;
  const post = (body: BodyInit | undefined, query = "") => object(new Request(
    url + query,
    {
      method: "POST",
      headers: { authorization: "Bearer ghu_ann" },
      body,
      duplex: "half",
    } as RequestInit));
  const written = () => [...fake.state.storage.data.keys()]
    .filter((key) => /^p(sec|ver|man)/.test(key)).length;
  return { ...fake, context, id, tool, post, written, object, token, h };
}

const reasonsOf = (result: ToolResult) => {
  assert.equal(result.isError, true);
  return result.structuredContent!.reasons as string[];
};

describe("import_proposal", () => {
  it("previews, writing nothing", async () => {
    const { tool, written } = await started();
    const { result } = await tool({ markdown: fixture });
    assert.ok(!result.isError, result.content[0].text);
    const shown = result.structuredContent!;
    assert.deepEqual([shown.sections, shown.rules, shown.deleted], [5, 8, 2]);
    assert.deepEqual(shown.added, ["R0.1", "R0.2", "R0.5", "R2.1", "R2.4", "R2.9",
      "R2.12", "R7.3"]);
    assert.match(shown.preview as string, /version 1/);
    assert.equal(written(), 0);
  });

  it("keeps every id and byte as version 1", async () => {
    const { tool, context, id } = await started();
    const { result } = await tool({ markdown: fixture, yes: true });
    assert.ok(!result.isError, result.content[0].text);
    const { state, version, matches } = result.structuredContent as {
      state: string;
      version: { n: number; by: object; added: string[] };
      matches: boolean;
    };
    assert.deepEqual([state, version.n, matches], ["imported", 1, true]);
    assert.deepEqual(version.by, { id: 100, login: "ann" });
    assert.equal(version.added.length, 8);
    assert.equal(exportMarkdown(await readProposal(context, id)), fixture);
    assert.equal((await listVersions(context, id)).versions.length, 1);
    // A new rule goes above the gap, and a deleted id is not given out again.
    await applyEdits(context, id, 1, [{ kind: "addRule", section: 2, text: "New." }]);
    assert.match(exportMarkdown(await readProposal(context, id)), /- R2\.13 New\./);
  });

  it("refuses a project that has a version", async () => {
    const { tool, written } = await started();
    await tool({ markdown: fixture, yes: true });
    const before = written();
    for (const yes of [false, true]) {
      const { result } = await tool({ markdown: fixture, yes });
      assert.match(result.content[0].text, /^PROJECT_NOT_EMPTY: .*version is 1;/);
    }
    assert.equal(written(), before);
  });

  it("rejects a malformed file whole, listing every problem", async () => {
    const { tool, written } = await started();
    const markdown = "## 1. A\n\n- R1.1 ok\n- R2.1 elsewhere\n- R1.2 （已刪除） gone\n\n" +
      "<details>\n<summary>Records</summary>\n\n- R1.1 was changed\n\n" +
      "Why.\n\n</details>\n";
    for (const yes of [false, true]) {
      const { result } = await tool({ markdown, yes });
      const reasons = reasonsOf(result);
      assert.equal(reasons.length, 3, reasons.join("\n"));
      assert.match(reasons[0], /^line 10: .*reword it/);
      assert.match(reasons[1], /^line 4: rule R2\.1/);
      assert.match(reasons[2], /^line 5: .*- R<s>\.<n> \(deleted\)/);
      assert.equal(result.content[0].text,
        ["PROPOSAL_INVALID: The Proposal was not written", ...reasons].join("\n"));
    }
    assert.equal(written(), 0);
  });

  it("lists more problems than one call takes arguments", async () => {
    const { tool } = await started();
    const { result } = await tool({ markdown: "x\n\n".repeat(200_000) });
    assert.ok(reasonsOf(result).length >= 200_000);
  });

  it("refuses a user without write access", async () => {
    const { tool, written } = await started("read");
    const { result } = await tool({ markdown: fixture, yes: true });
    assert.match(result.content[0].text, /^PROJECT_WRITE_DENIED: /);
    assert.equal(written(), 0);
  });

  it("takes a file of the largest size with every character escaped", async () => {
    const { tool } = await started();
    const paragraph = `${"é".repeat(8000)}\n\n`;
    const markdown = `## A\n\n${paragraph.repeat(65)}end\n`;
    const { result } = await tool({ markdown }, true);
    assert.ok(!result.isError, result.content[0].text);
  });

  it("refuses a message over the limit and a project id that is no UUID", async () => {
    const { tool } = await started();
    const long = await tool({ markdown: "x".repeat(3 * limits.exportBytes + 65_536) });
    assert.equal(long.error!.code, -32700);
    const bad = await tool({ markdown: "x", project: "../hosts" });
    assert.equal(bad.error!.message, "Invalid argument: project");
  });

  it("passes on a refusal's further fields without reasons", async () => {
    const refusing = harness({}, {
      [installationId]: () => Promise.resolve(new Response(
        JSON.stringify({ code: "SOME_CODE", message: "No", hint: "why" }),
        { status: 409 })),
    });
    const { access } = await signedIn(refusing);
    const answer = await rpc(refusing, access, call("tools/call", {
      name: "import_proposal",
      arguments: { project: crypto.randomUUID(), markdown: "x" },
    }));
    const { result } = await answer.json() as { result: ToolResult };
    assert.equal(result.content[0].text, "SOME_CODE: No");
    assert.deepEqual(result.structuredContent,
      { code: "SOME_CODE", message: "No", hint: "why" });
  });
});

describe("the import route", () => {
  const refusal = async (answer: Response) => {
    assert.equal(answer.status, 422);
    const body = await answer.json() as { code: string; reasons: string[] };
    assert.equal(body.code, "PROPOSAL_INVALID");
    return body.reasons.join("\n");
  };

  it("imports the body as it is", async () => {
    const { post, context, id } = await started();
    const checked = await post(fixture, "?check=1");
    assert.equal((await checked.json() as { latest: number }).latest, 0);
    const answer = await post(fixture);
    assert.equal((await answer.json() as { matches: boolean }).matches, true);
    assert.equal(exportMarkdown(await readProposal(context, id)), fixture);
  });

  it("stops reading an oversize body, before parsing it", async () => {
    const { post, written } = await started();
    let pulled = 0;
    const endless = new ReadableStream({
      pull(controller) {
        pulled += 1;
        controller.enqueue(new Uint8Array(64 * 1024));
      },
    });
    assert.match(await refusal(await post(endless)), /larger than the 1048576 byte/);
    assert.ok(pulled < 20, `${pulled} chunks read`);
    assert.equal(written(), 0);
  });

  it("refuses a missing body, a byte order mark and other encodings", async () => {
    const { post, written } = await started();
    assert.match(await refusal(await post(undefined)), /end with a newline/);
    assert.match(await refusal(await post("﻿## A\n")), /^line 1: /);
    assert.match(await refusal(await post(new Uint8Array([0xff, 10]))), /not UTF-8/);
    assert.equal(written(), 0);
  });
});
