// The tool `card_text`: the keys and English text of the in-chat cards' fixed strings.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import "./fake-cloudflare.test.ts";
import { body, call, harness, rpc, signedIn } from "./fake-mcp.test.ts";

const url = "https://pages.example/gh-nibfin/mcp-app/dashboard.html";
const table = { "header.refresh": "Refresh", "note.hint": "Keep {name}\n\"as is\"" };
const page = (strings: string, contract = 2) =>
  `<!doctype html><html><head>` +
  `<meta name="nibfin-mcp-app-contract" content="${contract}">${strings}` +
  `</head><body>view</body></html>`;
const script = (json: string) =>
  `<script type="application/json" id="nibfin-mcp-app-strings">${json}</script>`;
const good = page(script(JSON.stringify(table)));

let logMock: ReturnType<typeof mock.method>;
beforeEach(() => {
  logMock = mock.method(console, "log", () => {});
});
afterEach(() => logMock.mock.restore());

/** A signed-in client of a Worker whose view file is answered by `answer`, if given. */
async function make(answer: (() => Promise<Response>) | undefined) {
  const h = harness();
  const fetchBefore = h.deps.fetch;
  if (answer !== undefined) {
    (h.env as Record<string, unknown>).NIBFIN_MCP_APP_URL = url;
  }
  const { access } = await signedIn(h);
  const seen: (RequestInit | undefined)[] = [];
  const others: string[] = [];
  h.deps.fetch = ((input: string, init?: RequestInit) => {
    if (String(input) === url && answer !== undefined) {
      seen.push(init);
      return answer();
    }
    others.push(String(input));
    return fetchBefore(input, init);
  }) as typeof fetch;
  const run = async (args?: object) => body(await rpc(h, access,
    call("tools/call", { name: "card_text", arguments: args })));
  return { h, run, seen, others };
}

interface Result {
  content: { type: string; text: string }[];
  structuredContent: { strings: object; message?: string };
  isError?: boolean;
}

const serving = (html: string, status = 200) =>
  () => Promise.resolve(new Response(html, { status }));

describe("card_text", () => {
  it("answers the view's table as it is, from one anonymous read", async () => {
    const { run, seen, others } = await make(serving(good));
    const result = (await run()).result as Result;
    assert.deepEqual(result.structuredContent, { strings: table });
    assert.deepEqual(JSON.parse(result.content[0].text), { strings: table });
    assert.equal(result.isError, undefined);
    assert.equal(seen.length, 1);
    assert.equal(new Headers(seen[0]?.headers).get("authorization"), null);
    assert.deepEqual(others, []);
  });

  for (const [name, answer] of [
    ["has no table", serving(page(""))],
    ["has an unusable table", serving(page(script("{not json")))],
    ["has an empty table", serving(page(script("{}")))],
    ["has another contract version", serving(page(script('{"a":"b"}'), 1))],
    ["answers an error status", serving("", 500)],
    ["cannot be fetched", () => Promise.reject(new TypeError("fetch failed"))],
    ["is not configured", undefined],
  ] as const) {
    it(`says to leave labels out when the view ${name}`, async () => {
      const { run } = await make(answer);
      const result = (await run({})).result as Result;
      assert.deepEqual(result.structuredContent.strings, {});
      assert.match(result.structuredContent.message!, /Leave `labels` out/);
      assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
      assert.equal(result.isError, undefined);
    });
  }

  it("takes no argument", async () => {
    const { run, seen } = await make(serving(good));
    const error = (await run({ labels: {} })).error as { message: string };
    assert.match(error.message, /Invalid argument: labels/);
    assert.equal(seen.length, 0);
  });

  it("needs a sign-in", async () => {
    const { h, seen } = await make(serving(good));
    const answer = await h.send("/mcp", {
      method: "POST",
      body: JSON.stringify(call("tools/call", { name: "card_text" })),
    });
    assert.equal(answer.status, 401);
    assert.equal(seen.length, 0);
  });
});
