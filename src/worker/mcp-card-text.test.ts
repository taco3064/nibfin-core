// The card's string table and the `labels` argument of the card tools.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import "./fake-cloudflare.test.ts";
import { body, call, harness, type Harness, rpc, signedIn } from "./fake-mcp.test.ts";

const { cardStringsOf, labels } = await import("./mcp-card-text.ts");

const url = "https://pages.example/gh-nibfin/mcp-app/dashboard.html";
const meta = `<meta name="nibfin-mcp-app-contract" content="2">`;
const script = (json: string, attributes =
  `type="application/json" id="nibfin-mcp-app-strings"`) =>
  `<script ${attributes}>${json}</script>`;
const page = (head: string) =>
  `<!doctype html><html><head>${meta}${head}</head><body>view</body></html>`;
const long = ("Starts the job again.\n\t--option N  writes the number.\r\n").repeat(25);
const table = {
  "header.refresh": "Refresh",
  "note.hint": "Open <b> & keep {name}",
  "resume.long": long,
};
const good = page(script(JSON.stringify(table).replaceAll("<", "\\u003c")));
const cards = ["view_person", "view_repo", "view_hosts", "view_delivered"];

let logMock: ReturnType<typeof mock.method>;
beforeEach(() => {
  logMock = mock.method(console, "log", () => {});
});
afterEach(() => logMock.mock.restore());

describe("cardStringsOf", () => {
  const of = (head: string) => cardStringsOf(page(head));

  it("reads a valid table, including long multi-line values", () => {
    assert.ok(long.length > 1000);
    assert.deepEqual(cardStringsOf(good), table);
    for (const attributes of [
      `id="nibfin-mcp-app-strings" type="application/json"`,
      `id='nibfin-mcp-app-strings' type='APPLICATION/JSON'`,
      `id=nibfin-mcp-app-strings type=application/json`,
    ]) {
      assert.deepEqual(of(script('{"a":"b"}', attributes)), { a: "b" });
    }
  });

  it("bounds a value's length", () => {
    const text = (n: number) => script(JSON.stringify({ k: "x".repeat(n) }));
    assert.equal(of(text(4000))?.k.length, 4000);
    assert.equal(of(text(4001)), undefined);
  });

  it("gives no table for anything outside the bounds, and never throws", () => {
    const many = Object.fromEntries(
      Array.from({ length: 1001 }, (_, i) => [`k${i}`, "v"]));
    const bad: string[] = [
      "",
      script('{"a":"b"}', `type="text/plain" id="nibfin-mcp-app-strings"`),
      script('{"a":"b"}', `type="application/json" id="other"`),
      script("{}"),
      script("{not json"),
      script("[]"),
      script("null"),
      script('"text"'),
      script('{"a":1}'),
      script('{"a":""}'),
      script('{"bad key":"x"}'),
      script('{"_a":"x"}'),
      script('{"a":"x\\u0000y"}'),
      script('{"a":"x\\u001by"}'),
      script(JSON.stringify(many)),
      script(JSON.stringify({ a: "x".repeat(70_000) })),
      `<script type="application/json" id="nibfin-mcp-app-strings">{"a":"b"}`,
    ];
    for (const head of bad) {
      assert.equal(of(head), undefined, head.slice(0, 60));
    }
    // A script outside the head is not read.
    const outside =
      `<html><head>${meta}</head><body>${script('{"a":"b"}')}</body></html>`;
    assert.equal(cardStringsOf(outside), undefined);
    const limit = Object.fromEntries(
      Array.from({ length: 1000 }, (_, i) => [`k${i}`, "v"]));
    assert.equal(of(script(JSON.stringify(limit)))?.k0, "v");
  });
});

describe("the card tools", () => {
  let fetchBefore: typeof fetch;
  async function make(answer: (() => Response) | undefined) {
    const h = harness();
    fetchBefore = h.deps.fetch;
    if (answer !== undefined) {
      (h.env as Record<string, unknown>).NIBFIN_MCP_APP_URL = url;
    }
    const { access } = await signedIn(h);
    h.deps.fetch = ((input: string, init?: RequestInit) =>
      String(input) === url && answer !== undefined
        ? Promise.resolve(answer())
        : fetchBefore(input, init)) as typeof fetch;
    return { h, access };
  }
  const ask = async (h: Harness, access: string, method: string, params?: object) =>
    body(await rpc(h, access, call(method, params)));
  const listed = async (h: Harness, access: string) =>
    ((await ask(h, access, "tools/list")).result as {
      tools: {
        name: string;
        description: string;
        inputSchema: { properties: Record<string, unknown> };
        annotations: object;
        _meta?: unknown;
      }[];
    }).tools;

  const view = (tools: Awaited<ReturnType<typeof listed>>) =>
    tools.map((tool) => [tool.name, tool.description]);

  it("ends each card tool with the same note that points to card_text", async () => {
    const base = await make(undefined);
    const plain = await listed(base.h, base.access);
    const { h, access } = await make(() => new Response(good));
    const tools = await listed(h, access);
    const notes = new Set<string>();
    for (const tool of tools) {
      const before = plain.find((item) => item.name === tool.name)!;
      assert.deepEqual(tool.annotations, before.annotations, tool.name);
      if (!cards.includes(tool.name)) {
        assert.equal(tool.description, before.description);
        continue;
      }
      assert.ok(tool.description.startsWith(before.description));
      notes.add(tool.description.slice(before.description.length));
      assert.deepEqual(tool._meta, { ui: { resourceUri: "ui://nibfin/dashboard" } });
      assert.ok("labels" in tool.inputSchema.properties);
    }
    assert.equal(notes.size, 1);
    const [note] = notes;
    assert.match(note, /opens a card/);
    assert.match(note, /does not write in English/);
    assert.match(note, /`card_text`, once in a conversation/);
    assert.match(note, /leave `labels` out for English/);
    assert.match(JSON.stringify(labels), /keys `card_text` answers/);
  });

  it("keeps a table as large as the published one out of the list", async () => {
    const large = Object.fromEntries(Array.from({ length: 233 }, (_, i) =>
      [`sample.key${i}`, `Sample text ${i} of the card, as long as a sentence`]));
    assert.ok(Object.keys(large).length >= 233);
    assert.ok(JSON.stringify(large).length >= 10_800);
    const { h, access } = await make(
      () => new Response(page(script(JSON.stringify(large)))));
    const tools = await listed(h, access);
    assert.ok(tools.find((t) => t.name === "view_person")!.description
      .includes("card_text"));
    for (const tool of tools) {
      assert.ok(tool.description.length <= 3000,
        `${tool.name} has ${tool.description.length} characters`);
    }
    assert.doesNotMatch(JSON.stringify(tools), /sample\.key|Sample text/);
  });

  it("gives no note without a usable table, and still takes labels", async () => {
    const base = await make(undefined);
    const plain = await listed(base.h, base.access);
    assert.ok(plain.some((tool) => tool.name === "card_text"));
    for (
      const answer of [
        () => new Response(page("")),
        () => new Response(page(script("{not json"))),
        () => new Response(page(script("{}"))),
        () => new Response(good.replace('content="2"', 'content="1"')),
        () => new Response("", { status: 500 }),
      ]
    ) {
      const { h, access } = await make(answer);
      const tools = await listed(h, access);
      assert.deepEqual(view(tools), view(plain));
      for (const name of cards) {
        assert.ok("labels" in tools.find((t) => t.name === name)!.inputSchema.properties);
      }
    }
  });

  it("accepts labels of any value and answers as without it", async () => {
    const { h, access } = await make(() => new Response(good));
    const run = async (name: string, args: object) => {
      const reply = await ask(h, access, "tools/call", { name, arguments: args });
      return JSON.stringify(reply);
    };
    const own: Record<string, object> = {
      view_person: {},
      view_repo: { repo: "o/r" },
      view_hosts: {},
      view_delivered: {},
    };
    for (const name of cards) {
      const without = await run(name, own[name]);
      for (
        const labels of [
          { "header.refresh": "重新整理" },
          { a: 1, b: { c: 2 }, d: null, e: ["x"] },
          "text",
          ["a"],
          null,
          7,
        ]
      ) {
        const got = await run(name, { ...own[name], labels });
        assert.doesNotMatch(got, /Invalid argument/);
        assert.equal(got, without, name);
      }
    }
    assert.match(await run("whoami", { labels: {} }), /Invalid argument: labels/);
  });
});
