// What `/mcp` answers to a request with no Authorization header: discovery, the resource
// methods, the docs tools and "method not found" as signed in, and a challenge to sign
// in for every other tool call (Proposal R14.32).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import "./fake-cloudflare.test.ts";
import {
  body,
  call,
  harness,
  type Harness,
  origin,
  rpc,
  signedIn,
  whoami,
} from "./fake-mcp.test.ts";

const { mcpAppContract } = await import("./mcp-app.ts");
const { limits } = await import("./proposal/model.ts");

const fixture = readFileSync(
  new URL("testdata/docs/llms-full.txt", import.meta.url), "utf8");
const docsUrl = "https://docs.example/llms-full.txt";
const viewUrl = "https://view.example/dashboard.html";
const view =
  `<head><meta name="nibfin-mcp-app-contract" content="${mcpAppContract}"></head>`;
const metadata =
  `resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`;

let logMock: ReturnType<typeof mock.method>;
beforeEach(() => {
  logMock = mock.method(console, "log", () => {});
});
afterEach(() => logMock.mock.restore());

/** A harness with the docs and the in-chat view published, and what was asked. */
function published(docs = docsUrl) {
  const h = harness({ "POST /applications/Iv1.client/token": { status: 404 } });
  Object.assign(h.env, { NIBFIN_DOCS_URL: docs, NIBFIN_MCP_APP_URL: viewUrl });
  const asked: string[] = [];
  const objects: string[] = [];
  const before = h.deps.fetch;
  h.deps.fetch = (async (input: string, init?: RequestInit) => {
    asked.push(String(input));
    if (String(input) === docsUrl) {
      return new Response(fixture);
    }
    return String(input) === viewUrl ? new Response(view) : before(input, init);
  }) as typeof fetch;
  const get = h.env.QUEUE.get;
  h.env.QUEUE.get = (id) => {
    objects.push(String(id));
    return get(id);
  };
  return { h, asked, objects };
}

const post = (
  h: Harness,
  message: unknown,
  headers: Record<string, string> = {},
) =>
  h.send("/mcp", {
    method: "POST",
    headers,
    body: typeof message === "string" ? message : JSON.stringify(message),
  });

const tool = (name?: string, args?: unknown) =>
  call("tools/call", { name, arguments: args });

describe("MCP without a sign-in", () => {
  it("answers discovery as for a signed-in user", async () => {
    const { h } = published();
    const { access } = await signedIn(h);
    for (const message of [
      call("initialize", { protocolVersion: "2025-06-18" }),
      call("ping"),
      call("tools/list"),
    ]) {
      const anonymous = await post(h, message);
      assert.equal(anonymous.status, 200);
      assert.deepEqual(await body(anonymous), await body(await rpc(h, access, message)));
    }
    const list = await body(await post(h, call("tools/list")));
    assert.match(JSON.stringify(list), /"resourceUri":"ui:\/\/nibfin\/dashboard"/);
  });

  it("answers the resource methods as for a signed-in user", async () => {
    const { h } = published();
    const { access } = await signedIn(h);
    const same = async (message: unknown) => {
      const anonymous = await post(h, message);
      assert.equal(anonymous.status, 200);
      const answer = await body(anonymous);
      assert.deepEqual(answer, await body(await rpc(h, access, message)));
      return JSON.stringify(answer);
    };
    const read = call("resources/read", { uri: "ui://nibfin/dashboard" });
    const unknown = call("resources/read", { uri: "ui://nibfin/other" });
    assert.match(await same(call("resources/list")), /"name":"nibfin_dashboard"/);
    assert.match(await same(call("resources/templates/list")), /"resourceTemplates"/);
    assert.match(await same(read), /nibfin-mcp-app-contract/);
    assert.match(await same(unknown), /-32002/);
    Object.assign(h.env, { NIBFIN_MCP_APP_URL: "" });
    assert.match(await same(call("resources/list")), /"resources":\[\]/);
    assert.match(await same(read), /-32002/);
  });

  it("answers an unsupported method as not found, signed in or not", async () => {
    const { h } = published();
    const { access } = await signedIn(h);
    for (const message of [
      call("prompts/list"),
      { jsonrpc: "2.0", id: 1, method: 1 },
    ]) {
      const anonymous = await post(h, message);
      assert.equal(anonymous.status, 200);
      const answer = await body(anonymous);
      assert.equal((answer.error as { code: number }).code, -32601);
      assert.deepEqual(answer, await body(await rpc(h, access, message)));
    }
  });

  it("accepts notifications and client responses and runs nothing", async () => {
    const { h, asked, objects } = published();
    for (const message of [
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", method: "tools/call", params: { name: "whoami" } },
      { jsonrpc: "2.0", id: 3, result: {} },
    ]) {
      assert.equal((await post(h, message)).status, 202);
    }
    assert.deepEqual([asked, objects], [[], []]);
  });

  it("runs the docs tools, reading only the public docs", async () => {
    const { h, asked, objects } = published();
    const { access } = await signedIn(h);
    for (const message of [
      tool("docs_search", { query: "consent before work starts" }),
      tool("docs_read", { path: "cli" }),
      tool("docs_read", { path: "nothing" }),
    ]) {
      const signed = await body(await rpc(h, access, message));
      asked.length = 0;
      objects.length = 0;
      const anonymous = await post(h, message);
      assert.equal(anonymous.status, 200);
      assert.deepEqual(await body(anonymous), signed);
      assert.deepEqual([asked, objects], [[docsUrl], []]);
    }
    const bad = await body(await post(h, tool("docs_search", { query: "" })));
    assert.equal((bad.error as { code: number }).code, -32602);
  });

  it("answers a docs refusal as a failed tool", async () => {
    const { h } = published("");
    const answer = await body(await post(h, tool("docs_search", { query: "station" })));
    const { isError, structuredContent } = answer.result as
      { isError: boolean; structuredContent: { code: string } };
    assert.ok(isError);
    assert.equal(structuredContent.code, "DOCS_UNAVAILABLE");
  });

  it("asks to sign in for every other tool call before anything runs", async () => {
    const { h, asked, objects } = published();
    for (const message of [
      whoami,
      tool("other"),
      tool(),
      call("tools/call"),
      tool("import_proposal", { markdown: "a".repeat(70_000) }),
    ]) {
      const answer = await post(h, message);
      assert.equal(answer.status, 401);
      assert.equal(answer.headers.get("www-authenticate"), `Bearer ${metadata}`);
      assert.deepEqual(
        await body(answer), { error_description: "Sign in to use Nibfin" });
    }
    assert.deepEqual([asked, objects], [[], []]);
  });

  it("refuses a body or version it cannot read before asking to sign in", async () => {
    const { h } = published();
    for (const message of ["", "{", "[]", `"${"a".repeat(70_000)}"`]) {
      assert.equal((await post(h, message)).status, 400);
    }
    // Longer than even `import_proposal` takes, so it is not parsed.
    const huge = "a".repeat(3 * limits.exportBytes + 64 * 1024 + 1);
    assert.equal((await post(h, huge)).status, 400);
    const version = await post(h, whoami, { "mcp-protocol-version": "1999-01-01" });
    assert.equal(version.status, 400);
  });

  it("never serves a request with an Authorization header as one without", async () => {
    const { h, asked, objects } = published();
    const messages = [
      call("initialize"),
      call("tools/list"),
      tool("docs_search", { query: "station" }),
      call("resources/list"),
      call("prompts/list"),
    ];
    for (const message of messages) {
      for (const header of ["", "Basic YTpi", "Bearer", "Bearer nonsense"]) {
        const answer = await post(h, message, { authorization: header });
        assert.equal(answer.status, 401);
        const invalid = header === "Bearer nonsense" ? `error="invalid_token", ` : "";
        assert.equal(
          answer.headers.get("www-authenticate"), `Bearer ${invalid}${metadata}`);
        assert.equal((await body(answer)).error,
          header === "Bearer nonsense" ? "invalid_token" : undefined);
      }
    }
    assert.deepEqual([asked, objects], [[], []]);
    const { access } = await signedIn(h);
    const forged = access.replace(/.{5}$/, "AAAAA");
    for (const token of [forged, "ghu_unknown"]) {
      for (const message of messages) {
        const answer = await rpc(h, token, message);
        assert.equal(answer.status, 401);
        assert.equal(answer.headers.get("www-authenticate"),
          `Bearer error="invalid_token", ${metadata}`);
        assert.equal((await body(answer)).error, "invalid_token");
      }
    }
  });
});
