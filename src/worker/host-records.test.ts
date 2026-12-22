import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import "./fake-cloudflare.test.ts";
import { call, harness, type Harness, rpc, signedIn } from "./fake-mcp.test.ts";
import {
  parseRecordCursor,
  recentOf,
  recordPage,
  summaryOf,
} from "./host-records.ts";
import type { Finished } from "./views.ts";

const { json } = await import("./http.ts");

type Row = Record<string, unknown>;

let logMock: ReturnType<typeof mock.method>;
beforeEach(() => {
  logMock = mock.method(console, "log", () => {});
});
afterEach(() => logMock.mock.restore());

const job = (endedAt: number, fields: Partial<Finished> = {}): Finished => ({
  repo: "ann/app",
  stage: "verify",
  host: "box",
  startedAt: 1,
  endedAt,
  result: "JOB_FAILED",
  ...fields,
});

/** Every page of the failures, adding what `later` gives after each one. */
function walk(records: Finished[], later: (page: number) => void = () => {}) {
  const given: Finished[] = [];
  let next: string | undefined;
  let page = 0;
  do {
    const cursor = next === undefined ? undefined : parseRecordCursor(next);
    const answer = recordPage(records, {}, cursor);
    given.push(...answer.records);
    next = answer.next;
    later(page++);
  } while (next !== undefined);
  return given;
}

const hosts = (records: Finished[]) => records.map((record) => record.host).sort();

describe("the records of the stations view", () => {
  it("counts each outcome", () => {
    const records = ["success", "success", "ISSUE_CLOSED", "JOB_FAILED", "X"]
      .map((result, i) => job(i, { result }));
    assert.deepEqual(
      summaryOf(records), { success: 2, failed: 2, ISSUE_CLOSED: 1 });
  });

  it("takes the 20 newest of any result", () => {
    const records = Array.from(
      { length: 25 }, (_, i) => job(i, { result: "success" }));
    assert.deepEqual(recentOf(records).map((record) => record.endedAt),
      Array.from({ length: 20 }, (_, i) => 24 - i));
  });

  it("has a next page only when more follow", () => {
    const full = Array.from({ length: 50 }, (_, i) => job(i));
    assert.equal(recordPage(full, {}).next, undefined);
    assert.match(recordPage([...full, job(50)], {}).next!, /^1\.[0-9a-f]{1,8}\.1$/);
  });

  it("gives records that ended together once each", () => {
    const records = Array.from({ length: 120 }, (_, i) => job(5, { host: `h${i}` }));
    assert.deepEqual(hosts(walk(records)), hosts(records));
  });

  it("gives records that are identical as often as there are", () => {
    const records = [
      ...Array.from({ length: 49 }, (_, i) => job(100 + i)),
      ...Array.from({ length: 130 }, () => job(5)),
      job(1),
    ];
    const given = walk(records);
    assert.equal(given.length, 180);
    assert.equal(given.filter((record) => record.endedAt === 5).length, 130);
  });

  it("stays right while records arrive and expire", () => {
    const records = Array.from({ length: 130 }, (_, i) => job(1000 - i));
    const given = walk(records, (page) => {
      // A newer record arrives, and the record the cursor names expires with others.
      records.unshift(job(2000 + page));
      if (page === 0) {
        records.splice(records.findIndex((record) => record.endedAt === 951), 1);
        records.splice(-10);
      }
    });
    assert.deepEqual(given.map((record) => record.endedAt),
      Array.from({ length: 120 }, (_, i) => 1000 - i));
  });

  it("refuses a cursor of another form", () => {
    for (const cursor of ["", "5", "5.ab", "5.ab.0", "x.ab.1", "5.XY.1", "5.ab.1.2"]) {
      assert.throws(() => parseRecordCursor(cursor), { code: "CURSOR_INVALID" });
    }
  });
});

describe("view_hosts records", () => {
  async function started(records: Finished[] = []) {
    const status = {
      hosts: [],
      shared: { total: 0, busy: 0 },
      verification: { total: 0, busy: 0 },
      queued: 0,
      running: 0,
      jobs: [],
      records,
      diagnostics: [],
    };
    const installations = [{ id: 42, account: { login: "ann", type: "User" } }];
    const h = harness({
      "GET /user/installations": { status: 200, body: { installations } },
      "POST /graphql": {
        status: 200, body: { data: { repository: { i0: { state: "OPEN" } } } },
      },
    }, {
      42: (request: Request) => Promise.resolve(json(200,
        new URL(request.url).pathname.endsWith("/mine")
          ? { repos: [], hosts: [] }
          : status)),
    });
    const { access } = await signedIn(h);
    return { h, access };
  }

  interface Result {
    content: { text: string }[];
    structuredContent: { records: Row[]; recent: Row[] } & Row;
    isError?: boolean;
  }

  async function tool(h: Harness, access: string, args: object) {
    const answer = await rpc(h, access,
      call("tools/call", { name: "view_hosts", arguments: args }));
    return await answer.json() as { result: Result; error?: object };
  }

  const job = (
    repo: string,
    endedAt: number,
    result: string,
    { issue, stage = "shape" }: { issue?: number; stage?: string } = {},
  ) => ({ repo, issue, stage, host: "box", startedAt: 1000, endedAt, result });

  const records = [
    job("ann/app", 9000, "success", { issue: 1 }),
    job("ann/app", 8000, "JOB_FAILED", { issue: 2, stage: "deliver" }),
    job("Ann/Lib", 7000, "ISSUE_CLOSED", { issue: 3 }),
    job("ann/app", 6000, "JOB_FAILED", { stage: "verify" }),
    ...Array.from({ length: 60 },
      (_, i) => job("ann/many", 5000 - i, "JOB_STOPPED", { stage: "route" })),
  ];

  async function asking(asked: object = {}) {
    const { h, access } = await started(records);
    const { result } = await tool(h, access, asked);
    assert.ok(!result.isError, result.content[0].text);
    return { text: result.content[0].text, data: result.structuredContent };
  }

  const ends = (rows: Row[]) =>
    rows.map((row) => Date.parse(row.endedAt as string));

  it("counts every record and pages those not successful", async () => {
    const { text, data } = await asking();
    const summary = { success: 1, failed: 62, ISSUE_CLOSED: 1 };
    assert.deepEqual(data.summary, summary);
    assert.equal(data.recordsTotal, 63);
    assert.equal(data.records.length, 50);
    assert.deepEqual(ends(data.records).slice(0, 4), [8000, 7000, 6000, 5000]);
    assert.equal(data.recent.length, 20);
    assert.deepEqual(ends(data.recent).slice(0, 2), [9000, 8000]);
    assert.match(text,
      /Finished in 24 h: 1 succeeded, 62 failed, 1 stopped \(Issue closed\)\./);
    assert.equal(
      data.recent[0].issueUrl, "https://github.com/ann/app/issues/1");
    assert.equal(
      data.records[1].issueUrl, "https://github.com/Ann/Lib/issues/3");
    assert.ok(!("issueUrl" in data.records[2]));

    const next = await asking({ cursor: data.next });
    assert.deepEqual(next.data.summary, summary);
    assert.deepEqual(next.data.recent, data.recent);
    assert.equal(next.data.recordsTotal, 63);
    assert.ok(!("next" in next.data));
    assert.deepEqual(ends([...data.records, ...next.data.records]),
      records.slice(1).map((record) => record.endedAt));
  });

  it("filters by repository, job stage and result", async () => {
    const cases: [object, number, number][] = [
      [{ repo: "ANN/lib" }, 1, 7000],
      [{ repo: "github.com/ann/app" }, 3, 9000],
      [{ jobStage: "deliver" }, 1, 8000],
      [{ result: "success" }, 1, 9000],
      [{ result: "ISSUE_CLOSED" }, 1, 7000],
      [{ result: "JOB_FAILED" }, 2, 8000],
      [{ result: "failed" }, 62, 8000],
      [{ repo: "ann/app", jobStage: "verify", result: "failed" }, 1, 6000],
    ];
    for (const [asked, total, newest] of cases) {
      const { data } = await asking(asked);
      assert.equal(data.recordsTotal, total, JSON.stringify(asked));
      assert.equal(ends(data.records)[0], newest, JSON.stringify(asked));
      assert.equal(data.recent.length, 20);
      assert.deepEqual(data.summary, { success: 1, failed: 62, ISSUE_CLOSED: 1 });
    }
    const none = await asking({ repo: "ann/none" });
    assert.deepEqual([none.data.records, none.data.recordsTotal], [[], 0]);
  });

  it("refuses a repository, a job stage or a cursor that cannot be one", async () => {
    const { h, access } = await started();
    for (const [repo, expected] of [
      ["foo", /^INVALID_ARGUMENT/], ["gitlab.com/a/b", /^INVALID_ARGUMENT/],
      ["ann/..", /^REPO_INVALID/],
    ] as const) {
      const { result } = await tool(h, access, { repo });
      assert.equal(result.isError, true);
      assert.match(result.content[0].text, expected);
    }
    const { error } = await tool(h, access, { jobStage: "build" });
    assert.match(JSON.stringify(error), /jobStage/);
    const asked = h.deps.calls.length;
    const { result } = await tool(h, access, { cursor: "1.x.1" });
    assert.match(result.content[0].text, /^CURSOR_INVALID/);
    assert.equal(h.deps.calls.length, asked);
  });

  it("says what it takes and what the Issue views tell", async () => {
    const { h, access } = await started();
    const answer = await rpc(h, access, call("tools/list"));
    const { result } = await answer.json() as {
      result: {
        tools: {
          name: string;
          description: string;
          inputSchema: { properties: object };
        }[];
      };
    };
    const named = (name: string) => result.tools.find((item) => item.name === name)!;
    assert.deepEqual(Object.keys(named("view_hosts").inputSchema.properties),
      ["org", "labels", "repo", "jobStage", "result", "cursor"]);
    assert.match(named("view_hosts").description, /comment on that Issue/);
    for (const name of ["view_person", "view_repo"]) {
      assert.match(named(name).description, /`deliver` with `shaped`/);
      assert.match(named(name).description, /`runs` is always null/);
    }
  });
});
