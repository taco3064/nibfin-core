// The docs tools: the setting, how the docs file is fetched and refused, and what the
// MCP endpoint answers. The fixture is described in `docs-index.test.ts`.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import "./fake-cloudflare.test.ts";
import { call, harness, type Harness, rpc, signedIn } from "./fake-mcp.test.ts";
import { fakeDeps } from "./fake-worker.test.ts";
import type { WorkerEnv } from "./config.ts";

const { docsUrlOf } = await import("./config.ts");
const { docsIndexOf, readDocs } = await import("./docs.ts");

const fixture = readFileSync(
  new URL("testdata/docs/llms-full.txt", import.meta.url), "utf8");
const site = "https://taco3064.github.io/gh-nibfin/";
const url = `${site}llms-full.txt`;
const cap = 320 * 1024;
const small = (body: string) => `<!-- page: ${site} -->\n# Home\n\n${body}\n`;

let logMock: ReturnType<typeof mock.method>;
beforeEach(() => {
  logMock = mock.method(console, "log", () => {});
});
afterEach(() => logMock.mock.restore());

const env = (value?: string) => ({ NIBFIN_DOCS_URL: value }) as WorkerEnv;

describe("docsUrlOf", () => {
  it("accepts only an absolute https URL, never logging the value", () => {
    assert.equal(docsUrlOf(env()), undefined);
    assert.equal(docsUrlOf(env("  ")), undefined);
    assert.equal(logMock.mock.callCount(), 0);
    assert.equal(docsUrlOf(env(` ${url} `)), url);
    for (const bad of ["http://pages.example/a.txt", "not a url"]) {
      assert.equal(docsUrlOf(env(bad)), undefined);
    }
    assert.equal(logMock.mock.callCount(), 2);
    assert.match(JSON.stringify(logMock.mock.calls[0].arguments), /DOCS_URL_INVALID/);
    assert.doesNotMatch(JSON.stringify(logMock.mock.calls), /not a url|pages\.example/);
  });
});

describe("readDocs", () => {
  function deps(answer: () => Response | Promise<Response>) {
    const seen: Array<{ url: string; init: RequestInit | undefined }> = [];
    return {
      ...fakeDeps(),
      seen,
      fetch: (async (input: string, init?: RequestInit) => {
        seen.push({ url: String(input), init });
        return answer();
      }) as typeof fetch,
    };
  }
  const refused = async (
    answer: () => Response | Promise<Response>,
    reason: RegExp,
    value = url,
  ) => {
    await assert.rejects(readDocs(deps(answer), env(value), { used: 0 }),
      (error: { code: string; message: string }) => {
        assert.equal(error.code, "DOCS_UNAVAILABLE");
        assert.match(error.message, reason);
        assert.ok(!error.message.includes(url));
        return true;
      });
  };

  it("fetches anonymously through the cache as one subrequest", async () => {
    const d = deps(() => new Response(fixture));
    const count = { used: 0 };
    assert.deepEqual(await readDocs(d, env(url), count), { url, text: fixture });
    assert.equal(count.used, 1);
    assert.equal(d.seen.length, 1);
    assert.equal(d.seen[0].url, url);
    const init = d.seen[0].init as RequestInit & { cf: unknown };
    assert.equal(new Headers(init.headers).get("authorization"), null);
    assert.deepEqual(init.cf, { cacheTtlByStatus: { "200-299": 300, "300-599": -1 } });
  });

  it("takes a file of exactly 320 KiB", async () => {
    const text = small("").padEnd(cap, "x");
    const got = await readDocs(deps(() => new Response(text)), env(url), { used: 0 });
    assert.equal(got.text.length, cap);
  });

  it("says why the file cannot be read", async () => {
    const unread = () => new Response(fixture);
    await refused(unread, /No docs address/, "");
    await refused(() => Promise.reject(new TypeError("down")), /could not be fetched/);
    await refused(() => new Response("", { status: 404 }), /answered 404/);
    await refused(() => new Response(new ReadableStream({
      start(controller) {
        controller.error(new TypeError("stream dropped"));
      },
    })), /could not be read/);
    await refused(() => new Response(small(""), {
      headers: { "content-length": String(cap + 1) },
    }), /larger than 320 KiB/);
    await refused(() => new Response(small("").padEnd(cap + 1, "x")),
      /larger than 320 KiB/);
    await refused(() => new Response("<html></html>"), /expected format/);
  });

  it("reuses the index of identical text and builds it anew otherwise", () => {
    const first = docsIndexOf({ url, text: small("one") });
    assert.equal(docsIndexOf({ url, text: small("one") }), first);
    const second = docsIndexOf({ url, text: small("two") });
    assert.notEqual(second, first);
    assert.notEqual(docsIndexOf({ url: `${url}?2`, text: small("two") }), second);
  });
});

interface ToolResult {
  content: Array<{ text: string }>;
  structuredContent: Record<string, unknown>;
  isError?: boolean;
}

async function started(file = fixture, value: string | undefined = url) {
  const h = harness();
  (h.env as Record<string, unknown>).NIBFIN_DOCS_URL = value;
  const { access } = await signedIn(h);
  const before = h.deps.fetch;
  h.deps.fetch = (async (input: string, init?: RequestInit) =>
    String(input) === url ? new Response(file) : before(input, init)) as typeof fetch;
  return { h, access };
}

async function tool(h: Harness, token: string, name: string, args: object) {
  const answer = await rpc(h, token, call("tools/call", { name, arguments: args }));
  return await answer.json() as { result: ToolResult; error?: { message: string } };
}

async function data(name: string, args: object, file = fixture) {
  const { h, access } = await started(file);
  const { result } = await tool(h, access, name, args);
  assert.ok(!result.isError, result.content[0].text);
  return result.structuredContent;
}

describe("the docs tools", () => {
  it("search the docs", async () => {
    const found = await data("docs_search", { query: "consent before work starts" });
    assert.equal(found.query, "consent before work starts");
    const [first] = found.results as Array<{ url: string }>;
    assert.equal(first.url,
      `${site}how-it-works/issues-and-labels/#consent-before-work-starts`);
    assert.deepEqual((await data("docs_search", { query: "zzzz" })).results, []);
  });

  it("refuse a query too long or without a word", async () => {
    const { h, access } = await started();
    for (const query of ["a ?", "x".repeat(257)]) {
      const { error } = await tool(h, access, "docs_search", { query });
      assert.equal(error?.message, "Invalid argument: query");
    }
  });

  it("read a page in parts", async () => {
    const first = await data("docs_read", { path: "cli" });
    assert.equal(first.url, `${site}cli/`);
    assert.equal(first.title, "CLI commands");
    assert.equal(first.start_line, 1);
    assert.equal(first.end_line, first.total_lines);
    assert.equal(first.next_start_line, undefined);
    const long = small("line\n".repeat(1500));
    const part = await data("docs_read", { path: "/" }, long);
    assert.deepEqual([part.end_line, part.next_start_line], [1000, 1001]);
    const rest = await data("docs_read", { path: "/", start_line: 1001 }, long);
    assert.deepEqual([rest.start_line, rest.end_line, rest.next_start_line],
      [1001, rest.total_lines, undefined]);
    const wide = await data("docs_read", { path: "/", start_line: 4 },
      small("y".repeat(70_000)));
    assert.equal(wide.line_cut, true);
  });

  it("refuse an unknown page and a start past the end", async () => {
    const { h, access } = await started();
    const unknown = (await tool(h, access, "docs_read", { path: "nothing" })).result;
    assert.equal(unknown.isError, true);
    assert.match(unknown.content[0].text, /^DOCS_PAGE_NOT_FOUND: .*docs_search/);
    const past = (await tool(h, access, "docs_read",
      { path: "cli", start_line: 100_000 })).result;
    assert.match(past.content[0].text, /^INVALID_ARGUMENT: .*past the end/);
  });

  it("answer a refusal without the setting while other tools work", async () => {
    const { h, access } = await started(fixture, "");
    for (const [name, args] of [
      ["docs_search", { query: "station" }],
      ["docs_read", { path: "cli" }],
    ] as const) {
      const { result } = await tool(h, access, name, args);
      assert.equal(result.isError, true);
      assert.equal(result.structuredContent.code, "DOCS_UNAVAILABLE");
    }
    assert.ok(!(await tool(h, access, "whoami", {})).result.isError);
  });
});
