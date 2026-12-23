// The in-chat view: the setting, the published file's contract check, and what the MCP
// endpoint answers about it.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import "./fake-cloudflare.test.ts";
import { body, call, harness, type Harness, rpc, signedIn } from "./fake-mcp.test.ts";
import { fakeDeps } from "./fake-worker.test.ts";
import type { WorkerEnv } from "./config.ts";

const { mcpAppUrlOf } = await import("./config.ts");
const { mcpAppContract, mcpAppUri, readMcpApp } = await import("./mcp-app.ts");

const url = "https://pages.example/gh-nibfin/mcp-app/dashboard.html";
const page = (meta: string) =>
  `<!doctype html><html><head>${meta}<title>x</title></head><body>view</body></html>`;
const tag = (version: string) =>
  `<meta name="nibfin-mcp-app-contract" content="${version}">`;
const good = page(tag(String(mcpAppContract)));

let logMock: ReturnType<typeof mock.method>;
beforeEach(() => {
  logMock = mock.method(console, "log", () => {});
});
afterEach(() => logMock.mock.restore());

interface Seen {
  url: string;
  init: RequestInit | undefined;
}

/** Deps whose fetch answers `answer` for the view and records what was asked. */
function deps(answer: () => Response | Promise<Response>) {
  const seen: Seen[] = [];
  return {
    ...fakeDeps(),
    seen,
    fetch: ((input: string, init?: RequestInit) => {
      seen.push({ url: String(input), init });
      return Promise.resolve(answer());
    }) as typeof fetch,
  };
}

const env = (value?: string) => ({ NIBFIN_MCP_APP_URL: value }) as WorkerEnv;

describe("mcpAppUrlOf", () => {
  it("accepts only an absolute https URL", () => {
    assert.equal(mcpAppUrlOf(env()), undefined);
    assert.equal(mcpAppUrlOf(env("  ")), undefined);
    assert.equal(logMock.mock.callCount(), 0);
    assert.equal(mcpAppUrlOf(env(` ${url} `)), url);
    for (const bad of ["http://pages.example/a.html", "not a url"]) {
      assert.equal(mcpAppUrlOf(env(bad)), undefined);
    }
    assert.equal(logMock.mock.callCount(), 2);
    assert.doesNotMatch(JSON.stringify(logMock.mock.calls), /not a url/);
    assert.match(JSON.stringify(logMock.mock.calls[0].arguments), /MCP_APP_URL_INVALID/);
  });
});

describe("readMcpApp", () => {
  const read = (answer: () => Response, value = url) => {
    const d = deps(answer);
    const count = { used: 0 };
    return readMcpApp(d, env(value), count).then((got) => ({ got, d, count }));
  };
  const code = async (answer: () => Response) =>
    (await read(answer)).got.refused?.code;

  it("is refused without a setting, and fetches nothing", async () => {
    const { got, d, count } = await read(() => new Response(good), "");
    assert.equal(got.refused?.code, "MCP_APP_NOT_CONFIGURED");
    assert.deepEqual([d.seen.length, count.used], [0, 0]);
  });

  it("serves a file of the same version, anonymously and through the cache", async () => {
    const { got, d, count } = await read(() => new Response(good));
    assert.equal(got.html, good);
    assert.equal(count.used, 1);
    assert.equal(d.seen[0].url, url);
    const init = d.seen[0].init as RequestInit & { cf: unknown };
    assert.equal(new Headers(init.headers).get("authorization"), null);
    assert.deepEqual(init.cf, { cacheTtlByStatus: { "200-299": 300, "300-599": -1 } });
  });

  it("reads the tag in either attribute order and quote style", async () => {
    for (const meta of [
      `<meta content="2" name="nibfin-mcp-app-contract">`,
      `<meta charset="utf-8"><meta name='nibfin-mcp-app-contract' content='2'>`,
      `<META NAME=nibfin-mcp-app-contract CONTENT=2 />`,
    ]) {
      assert.equal((await read(() => new Response(page(meta)))).got.html, page(meta));
    }
  });

  it("is refused when the file cannot be fetched", async () => {
    assert.equal(await code(() => new Response("", { status: 404 })),
      "MCP_APP_UNAVAILABLE");
    const failing = { ...deps(() => new Response()), fetch: (() =>
      Promise.reject(new TypeError("fetch failed"))) as typeof fetch };
    const got = await readMcpApp(failing, env(url), { used: 0 });
    assert.equal(got.refused?.code, "MCP_APP_UNAVAILABLE");
  });

  it("is refused when the body stream errors after a 200", async () => {
    const body = new ReadableStream({
      start(controller) {
        controller.error(new TypeError("stream dropped"));
      },
    });
    assert.equal(await code(() => new Response(body)), "MCP_APP_UNAVAILABLE");
  });

  it("is refused for a missing, invalid or different version", async () => {
    for (const html of [
      page(""),
      "<html><body>" + tag("1") + "</body></html>",
      page(tag("0")),
      page(tag("x")),
      page(tag("1234567890")),
      page(`<meta name="nibfin-mcp-app-contract">`),
    ]) {
      assert.equal(await code(() => new Response(html)), "MCP_APP_CONTRACT_MISSING");
    }
    const { got } = await read(() => new Response(page(tag("1"))));
    assert.equal(got.refused?.code, "MCP_APP_CONTRACT_MISMATCH");
    assert.match(got.refused.message, /contract 1.*speak 2/);
  });
});

describe("the MCP endpoint", () => {
  async function signed(value: string | undefined, answer: () => Response) {
    const h = harness();
    (h.env as Record<string, unknown>).NIBFIN_MCP_APP_URL = value;
    const { access } = await signedIn(h);
    const seen: string[] = [];
    h.deps.fetch = ((input: string, init?: RequestInit) => {
      if (String(input) === url) {
        seen.push(url);
        return Promise.resolve(answer());
      }
      return fetchBefore(input, init);
    }) as typeof fetch;
    return { h, access, seen };
  }
  let fetchBefore: typeof fetch;
  const ask = async (h: Harness, access: string, method: string, params?: object) =>
    body(await rpc(h, access, call(method, params)));
  const make = async (value: string | undefined, answer: () => Response) => {
    const h = harness();
    fetchBefore = h.deps.fetch;
    return signed(value, answer);
  };
  const toolsOf = async (h: Harness, access: string) =>
    ((await ask(h, access, "tools/list")).result as
      { tools: Array<{ name: string; _meta?: unknown }> }).tools;

  it("declares resources", async () => {
    const { h, access } = await make(url, () => new Response(good));
    const init = await ask(h, access, "initialize");
    assert.deepEqual((init.result as { capabilities: object }).capabilities,
      { tools: {}, resources: {} });
  });

  it("lists the resource only with a setting, and an empty template list", async () => {
    const on = await make(url, () => new Response(good));
    const list = (await ask(on.h, on.access, "resources/list")).result;
    assert.deepEqual(list, { resources: [{
      uri: mcpAppUri,
      name: "nibfin_dashboard",
      description: "The Nibfin Dashboard view for the view tools",
      mimeType: "text/html;profile=mcp-app",
    }] });
    assert.deepEqual((await ask(on.h, on.access, "resources/templates/list")).result,
      { resourceTemplates: [] });
    assert.equal(on.seen.length, 0);
    const off = await make(undefined, () => new Response(good));
    assert.deepEqual((await ask(off.h, off.access, "resources/list")).result,
      { resources: [] });
  });

  it("reads the file with no outside domain", async () => {
    const { h, access, seen } = await make(url, () => new Response(good));
    const read = await ask(h, access, "resources/read", { uri: mcpAppUri });
    assert.deepEqual(read.result, { contents: [{
      uri: mcpAppUri,
      mimeType: "text/html;profile=mcp-app",
      text: good,
      _meta: { ui: { csp: { connectDomains: [], resourceDomains: [] } } },
    }] });
    assert.equal(seen.length, 1);
  });

  it("refuses an unknown resource and a file that cannot be served", async () => {
    const { h, access } = await make(url, () => new Response(good));
    for (const params of [{ uri: "ui://other" }, {}]) {
      const error = (await ask(h, access, "resources/read", params)).error as
        { code: number; data?: unknown };
      assert.equal(error.code, -32002);
      assert.equal(error.data, undefined);
    }
    for (
      const [answer, expected] of [
        [() => new Response(page(tag("1"))), "MCP_APP_CONTRACT_MISMATCH"],
        [() => new Response(page("")), "MCP_APP_CONTRACT_MISSING"],
        [() => new Response("", { status: 500 }), "MCP_APP_UNAVAILABLE"],
      ] as const
    ) {
      const bad = await make(url, answer);
      const error = (await ask(bad.h, bad.access, "resources/read", { uri: mcpAppUri }))
        .error as { code: number; data: { code: string } };
      assert.deepEqual([error.code, error.data.code], [-32002, expected]);
    }
    const none = await make(undefined, () => new Response(good));
    const error = (await ask(none.h, none.access, "resources/read", { uri: mcpAppUri }))
      .error as { data: { code: string } };
    assert.equal(error.data.code, "MCP_APP_NOT_CONFIGURED");
  });

  it("links exactly the card tools while the version matches", async () => {
    const { h, access } = await make(url, () => new Response(good));
    const tools = await toolsOf(h, access);
    assert.deepEqual(
      tools.filter((t) => t._meta !== undefined).map((t) => [t.name, t._meta]),
      ["view_person", "view_repo", "view_hosts", "view_delivered"].map((name) =>
        [name, { ui: { resourceUri: mcpAppUri } }]));
    assert.equal(tools[0].name, "whoami");
    assert.equal(tools.length, 48);
  });

  it("links no tool otherwise", async () => {
    for (
      const [value, answer] of [
        [url, () => new Response(page(tag("1")))],
        [url, () => new Response("", { status: 404 })],
        [undefined, () => new Response(good)],
      ] as const
    ) {
      const { h, access } = await make(value, answer);
      assert.ok((await toolsOf(h, access)).every((t) => t._meta === undefined));
    }
  });
});
