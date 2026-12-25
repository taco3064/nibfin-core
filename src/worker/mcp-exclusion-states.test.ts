// The state names the `exclusion` tool answers, which the views use, beside those of the
// HTTP route, and what it says of a stop that no current comment explains.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import "./fake-cloudflare.test.ts";
import {
  formatRepairRecord,
  pendingDigest,
} from "../stages/repair-record.ts";
import { optionsRecordBody } from "../stages/fake-choice.test.ts";
import { exclusionRead } from "./exclusion.ts";
import { FakeGitHub } from "./fake-exclusion.test.ts";
import { body, call, harness, rpc, signedIn } from "./fake-mcp.test.ts";
import { appConfig } from "./fake-worker.test.ts";

let logMock: ReturnType<typeof mock.method>;
beforeEach(() => {
  logMock = mock.method(console, "log", () => {});
});
afterEach(() => logMock.mock.restore());

const cause = "<!-- nibfin:pending -->\nStop.";
const noCause =
  "No current Nibfin comment explains this stop. To let Nibfin go on, use resume.";
const noRecord = "No repair record covers this stop yet; see the pending comment";
const recordNames = /needs-person|waiting-for-choice/;

const recordOf = (status: "repairing" | "needs-person") =>
  `<!-- nibfin:repair -->\n${formatRepairRecord(
    { for: pendingDigest(cause), status, action: "advice", handled: [] },
    { category: "A", reason: "r", evidence: "e", done: "d", advice: "a" },
  )}`;

const chooseRecord = () =>
  `<!-- nibfin:repair -->\n${optionsRecordBody(pendingDigest(cause))}`;

/** A signed-in client and the GitHub whose Issue `o/r#7` it reads. */
async function client() {
  const h = harness();
  const { access } = await signedIn(h);
  const github = new FakeGitHub();
  const signIn = h.deps.fetch;
  h.deps.fetch = (input, init) => {
    const path = new URL(input as string).pathname;
    return path === "/app" || path === "/user" || path.startsWith("/repos/")
      ? github.fetch(input, init)
      : signIn(input, init);
  };
  const ask = async (args: object = {}) => (await body(await rpc(h, access,
    call("tools/call", {
      name: "exclusion",
      arguments: { repo: "o/r", issue: 7, ...args },
    })))) as {
    result: {
      isError?: boolean;
      content: Array<{ text: string }>;
      structuredContent: Record<string, unknown>;
    };
  };
  const read = async () => (await ask()).result.structuredContent;
  /** What `GET /exclusion` answers for the same Issue. */
  const http = async () => {
    const url = "https://w.example/exclusion?repo=o/r&issue=7";
    const request = new Request(url, { headers: { authorization: "Bearer ghu_me" } });
    const answer = await exclusionRead(github, appConfig, request);
    return await answer.json() as Record<string, unknown>;
  };
  return { h, access, github, ask, read, http };
}

describe("MCP exclusion states", () => {
  it("are the views' names, while the HTTP route keeps the record's", async () => {
    for (const [record, shown, kept] of [
      [recordOf("repairing"), "repairing", "repairing"],
      [chooseRecord(), "choose", "waiting-for-choice"],
      [recordOf("needs-person"), "act", "needs-person"],
    ]) {
      const { github, read, http } = await client();
      github.core(cause);
      github.core(record);
      const found = await read();
      const route = await http();
      assert.equal(found.state, shown);
      assert.equal(route.state, kept);
      assert.deepEqual(Object.keys(found).filter((key) => key !== "next"),
        Object.keys(route));
      assert.doesNotMatch(String(found.next), recordNames);
    }
  });

  it("is null without `pending`", async () => {
    const { github, read, http } = await client();
    github.labels = [];
    assert.equal((await read()).state, null);
    assert.equal((await http()).state, null);
  });

  it("are named in the description, without the record's names", async () => {
    const { h, access } = await client();
    const list = await body(await rpc(h, access, call("tools/list")));
    const { tools } = list.result as {
      tools: Array<{ name: string; description: string }>;
    };
    const described = (name: string) =>
      tools.find((tool) => tool.name === name)!.description;
    assert.match(described("exclusion"), /`repairing`.*`choose`.*`act`/);
    assert.doesNotMatch(described("exclusion") + described("answer"), recordNames);
    assert.match(described("stations"),
      /`created_at` is when the station was first registered.*again keeps it/);
  });

  it("words a refusal without the record's names, keeping the code", async () => {
    for (const [status, words] of [
      ["repairing", "being repaired by Nibfin"],
      ["needs-person", "waiting for a person to act"],
    ] as const) {
      const { github, ask } = await client();
      github.core(cause);
      github.core(recordOf(status));
      const { isError, content } = (await ask({ reply: "Go on." })).result;
      assert.equal(isError, true);
      assert.equal(content[0].text,
        `NOT_WAITING_FOR_CHOICE: The Issue is ${words}, not waiting for a choice: r`);
    }
  });
});

describe("MCP exclusion: a stop without a current comment", () => {
  const resume = "No current Nibfin comment explains this stop. When the user wants " +
    "Nibfin to go on, run resume.";

  it("says there is none and names resume as the one next step", async () => {
    const stops: Array<[string, (github: FakeGitHub) => void]> = [
      ["no comment", () => {}],
      ["an older comment", (github) => {
        github.core(cause, "2026-11-28T00:00:00Z");
        github.event("unlabeled", "pending", "2026-11-29T00:00:00Z");
      }],
      ["an older record", (github) => {
        github.core(cause, "2026-11-28T00:00:00Z");
        github.core(recordOf("needs-person"), "2026-11-28T01:00:00Z");
        github.event("unlabeled", "pending", "2026-11-29T00:00:00Z");
      }],
    ];
    for (const [name, change] of stops) {
      const { github, read, http } = await client();
      change(github);
      const found = await read();
      assert.deepEqual([found.state, found.cause, found.reason, found.next],
        ["act", null, noCause, resume], name);
      assert.equal((await http()).reason, noCause, name);
    }
  });

  it("points to a current comment that no record covers", async () => {
    const { github, read } = await client();
    github.core(cause);
    const found = await read();
    const { url } = found.cause as { url: string };
    assert.equal(found.reason, noRecord);
    assert.ok(String(found.next).includes(`stopped the Issue is ${url}.`));
  });

  it("answers as before when a record covers the current comment", async () => {
    const { github, read } = await client();
    github.core(cause);
    github.core(recordOf("needs-person"));
    const found = await read();
    assert.deepEqual([found.state, found.reason], ["act", "r"]);
    assert.match(String(found.next), /record's options could not be read/);
  });

  it("still says first that a closed Issue has nothing to answer", async () => {
    const { github, read } = await client();
    github.state = "closed";
    assert.match(String((await read()).next), /closed.*nothing to answer/);
  });
});
