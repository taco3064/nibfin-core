// The note about jobs that wait for a place, in the three status views run through the
// MCP endpoint over a fake GitHub and installation object.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import "./fake-cloudflare.test.ts";
import { call, harness, rpc, signedIn } from "./fake-mcp.test.ts";
import type { Reply } from "./fake-worker.test.ts";
import type { LiveJob, Status } from "./views.ts";

const { json } = await import("./http.ts");

let logMock: ReturnType<typeof mock.method>;
beforeEach(() => {
  logMock = mock.method(console, "log", () => {});
});
afterEach(() => logMock.mock.restore());

const ok = (body: unknown): Reply => ({ status: 200, body });

/** Issue 1 of `ann/app`, the only one the views list. */
const node = {
  number: 1,
  title: "T1",
  url: "https://github.com/ann/app/issues/1",
  createdAt: "2026-12-01T00:00:00Z",
  repository: { nameWithOwner: "ann/app", viewerPermission: "ADMIN" },
  labels: { nodes: [{ name: "scope" }] },
  issueDependenciesSummary: { totalBlockedBy: 0 },
  blockedBy: { nodes: [] },
};

const page = { hasNextPage: false, endCursor: "c" };

const issues = {
  view_person: { search: { issueCount: 1, pageInfo: page, nodes: [node] } },
  view_repo: {
    repository: {
      nameWithOwner: "ann/app",
      viewerPermission: "WRITE",
      issues: { totalCount: 1, pageInfo: page, nodes: [node] },
    },
  },
  view_hosts: {},
};

type Name = keyof typeof issues;

const names = Object.keys(issues) as Name[];

const queued = (waiting?: string, issue = 1): LiveJob => ({
  repo: "ann/app",
  issue,
  stage: "deliver",
  state: "queued",
  ...(waiting === undefined ? {} : { waiting }),
});

const statusWith = (jobs: LiveJob[]) => () => json(200, {
  hosts: [],
  shared: { total: 0, busy: 0 },
  verification: { total: 0, busy: 0 },
  queued: jobs.length,
  running: 0,
  jobs,
  records: [],
  diagnostics: [],
} satisfies Status);

/** The data of view `name`, with the installation's object answering `status`. */
async function view(name: Name, status: () => Response) {
  const h = harness({
    "GET /app": ok({ slug: "nibfin" }),
    "POST /graphql": ok({ data: issues[name] }),
  }, {
    42: (request) => Promise.resolve(new URL(request.url).pathname.endsWith("/mine")
      ? json(200, { repos: [], hosts: [] })
      : status()),
  });
  const { access } = await signedIn(h);
  const args = name === "view_repo" ? { repo: "ann/app" } : {};
  const answer = await rpc(h, access, call("tools/call", { name, arguments: args }));
  const { result } = await answer.json() as {
    result: {
      content: Array<{ text: string }>;
      structuredContent: Record<string, unknown>;
    };
  };
  assert.deepEqual(JSON.parse(result.content[1].text), result.structuredContent);
  return result.structuredContent;
}

describe("the note about jobs that wait for a place", () => {
  for (const name of names) {
    it(`is in ${name} when a listed job waits with NO_FREE_SLOT`, async () => {
      const data = await view(name,
        statusWith([queued("NO_FREE_SLOT"), queued("NO_FREE_SLOT")]));
      const note = data.waitingNote as string;
      for (const said of [
        /`NO_FREE_SLOT` starts by itself when a place becomes free on a connected/,
        /station that may run it/,
        /total counts only the places that this account's jobs use or could take now/,
        /can be 0 while the station works for another account it also serves/,
        /stays 0 while the station does no other work, check .* `gh nibfin status`/,
      ]) {
        assert.match(note, said);
      }
    });

    it(`is not in ${name} with other waiting codes or no waiting job`, async () => {
      for (const jobs of [
        [queued("NO_HOST"), queued("EARLIER_JOB")],
        [queued()],
        [],
      ]) {
        const data = await view(name, statusWith(jobs));
        assert.ok(!("waitingNote" in data));
      }
    });
  }

  it("explains only the codes of the listed jobs", async () => {
    const sent = { ...queued("STATION_FULL"), station: "laptop" };
    const one = await view("view_repo", statusWith([sent]));
    assert.match(one.waitingNote as string,
      /^A job with `STATION_FULL` was sent to the station named in `station`/);
    assert.doesNotMatch(one.waitingNote as string, /NO_FREE_SLOT/);
    const summary = one.summary as { issues: Array<{ nextJob: string }> };
    assert.equal(summary.issues[0].nextJob, "waiting");
    const both = await view("view_hosts",
      statusWith([queued("NO_FREE_SLOT"), sent]));
    assert.match(both.waitingNote as string,
      /`NO_FREE_SLOT` starts by itself.*`STATION_FULL` was sent.*station's total/);
  });

  it("is not in view_person for a job it does not list", async () => {
    const data = await view("view_person", statusWith([queued("NO_FREE_SLOT", 2)]));
    assert.deepEqual(data.liveJobs, []);
    assert.ok(!("waitingNote" in data));
  });

  it("is not in view_hosts when the status cannot be read", async () => {
    const data = await view("view_hosts",
      () => json(403, { code: "NOT_IN_INSTALLATION", message: "no" }));
    assert.ok("statusError" in data);
    assert.ok(!("waitingNote" in data));
  });
});
