import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  configFile,
  failure,
  fakeToken,
  type Handler,
  paged,
} from "../github/fake-github.test.ts";
import { issue as issueJson, pull } from "../github/fixtures.test.ts";
import { freshReads, GitHubError } from "../github/index.ts";
import {
  requestPerson,
  StageError,
} from "../stages/index.ts";
import { fakeBranches } from "../route/fake-branches.test.ts";
import { readRoute } from "../route/route.ts";
import {
  fakeHost,
  fakeTokens,
  workerEnv,
  workerRoute,
} from "../stages/fake-worker.test.ts";
import type { HostAnswer } from "../stages/host-socket.ts";
import {
  fakeIssue,
  type FakeIssue,
  fakeIssues,
  routeIssue,
  seedComment,
} from "../stages/fake-job.test.ts";
import { capture } from "./fake-io.test.ts";
import { readRouteInput } from "./route.ts";
import type { RunDeps } from "./run.ts";
import { ConfigError } from "../config/errors.ts";
import { parseRepairRecord, recordApplies } from "../stages/repair-record.ts";
import { configFileName } from "../config/file-name.ts";

/** The environment of the route job of acme/app#1; `job` overrides its fields. */
const jobEnv = (job: Record<string, unknown> = {}) => ({
  ...workerEnv(job),
  NIBFIN_GITHUB_TOKEN: fakeToken,
});

const queued: HostAnswer = { status: 202, body: { state: "queued", id: "j-1" } };
const ignored: HostAnswer = {
  status: 200,
  body: { state: "ignored", code: "ASSIGNEE_NOT_SERVED" },
};
const refused: HostAnswer = { status: 403, body: { code: "HOST_WAKE_OUT_OF_SCOPE" } };

const wake = (issue: number, stage: string, assignee?: number) => ({
  repo: "acme/app",
  issue,
  stage,
  ...(assignee === undefined ? {} : { assignee }),
});

/** A stage wake of `fakeIssue`, which carries its title. */
const staged = (issue: number, stage: string, assignee: number) =>
  ({ ...wake(issue, stage, assignee), title: "Add the widget" });

function routeDeps(overrides: Partial<FakeIssue> = {}, blockers: FakeIssue[] = []) {
  const issues = fakeIssues(fakeIssue(overrides), blockers);
  /** What the job socket answers; a test may replace it. */
  const socket: { answer: (body: Record<string, unknown>) => HostAnswer } = {
    answer: () => queued,
  };
  const host = fakeHost((body) => socket.answer(body));
  const tokens: string[] = [];
  const deps: RunDeps = {
    env: jobEnv(),
    connectJob: (_route, token) => {
      tokens.push(token);
      return Promise.resolve({
        client: issues.github.client,
        tokens: fakeTokens(token),
      });
    },
    post: host.post,
    stages: {
      scope: () => Promise.reject(new Error("no stage runs in a route run")),
      shape: () => Promise.reject(new Error("no stage runs in a route run")),
      deliver: () => Promise.reject(new Error("no stage runs in a route run")),
      review: () => Promise.reject(new Error("no stage runs in a route run")),
      repair: () => Promise.reject(new Error("no stage runs in a route run")),
      finish: () => Promise.reject(new Error("no stage runs in a route run")),
    },
  };
  return { issues, host, socket, deps, tokens };
}

const route = ["route", "--repo", "acme/app"];

describe("nibfin route --issue", () => {
  it("sends the Issue's stage to the Worker with the job's client", async () => {
    const t = routeDeps({ labels: ["scope"] });
    const result = await capture([...route, "--issue", "1"], t.deps);
    assert.equal(result.code, 0);
    assert.deepEqual(t.tokens, [fakeToken]);
    assert.deepEqual(t.host.wakes, [staged(1, "shape", 5)]);
    assert.equal(
      result.stdout,
      "Sent acme/app#1 · shape to the Worker: queued as job j-1\n",
    );
  });

  it("dispatches the Scope stage for a request", async () => {
    const t = routeDeps({ labels: ["request"] });
    const result = await capture([...route, "--issue", "1"], t.deps);
    assert.equal(result.code, 0);
    assert.deepEqual(t.host.wakes, [staged(1, "scope", 5)]);
  });

  for (const labels of [
    ["request", "pending"],
    ["scope", "pending"],
  ]) {
    it(`advises for ${labels.join(" and ")} without a cause`, async () => {
      const t = routeDeps({ labels });
      const result = await capture([...route, "--issue", "1"], t.deps);
      assert.equal(result.code, 0);
      assert.equal(
        result.stdout,
        "acme/app#1: repair (new)\nacme/app#1: repair: not classified, advice\n",
      );
      assert.deepEqual(t.host.wakes, []);
      assert.ok(t.issues.main.labels.includes("pending"));
      const [record] = t.issues.marked("repair");
      assert.match(record.body, /status=needs-person action=advice handled= -->/);
      // A later wake writes nothing more for that stop.
      const writes = t.issues.github.writes().length;
      const again = await capture([...route, "--issue", "1"], t.deps);
      assert.equal(again.code, 0);
      assert.equal(t.issues.github.writes().length, writes);
    });
  }

  it("writes nothing when the Worker does not serve the Assignee", async () => {
    const t = routeDeps({ labels: ["scope"] });
    t.socket.answer = () => ignored;
    const result = await capture([...route, "--issue", "1"], t.deps);
    assert.equal(result.code, 0);
    assert.deepEqual(t.issues.github.writes(), []);
    assert.match(result.stdout, /the Worker does not serve this Assignee/);
  });

  it("dispatches to the first of two Assignees, asking nobody", async () => {
    const assignees = [
      { id: 6, login: "other" },
      { id: 5, login: "taco" },
    ];
    const t = routeDeps({ labels: ["scope", "shaped"], assignees });
    const result = await capture([...route, "--issue", "1"], t.deps);
    assert.equal(result.code, 0);
    assert.deepEqual(t.host.wakes, [staged(1, "deliver", 6)]);
    assert.deepEqual(t.issues.github.writes(), []);
  });

  it("adds pending when the route fails", async () => {
    const t = routeDeps({ labels: ["scope"] });
    t.socket.answer = () => refused;
    const result = await capture([...route, "--issue", "1"], t.deps);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /^nibfin: HOST_WAKE_OUT_OF_SCOPE: /);
    assert.match(result.stdout, /Added pending to acme\/app#1/);
    assert.ok(t.issues.main.labels.includes("pending"));
  });
});

describe("nibfin route in a container that ran out of memory", () => {
  it("reports its failure as the memory budget and exits 137", async () => {
    const t = routeDeps({ labels: ["scope"] });
    t.socket.answer = () => refused;
    t.deps.oomKills = () => Promise.resolve(1);
    const result = await capture([...route, "--issue", "1"], t.deps);
    assert.equal(result.code, 137);
    const [comment] = t.issues.marked("pending");
    assert.match(comment.body, /- Code: `JOB_MEMORY_EXHAUSTED`/);
    assert.match(comment.body, /HOST_WAKE_OUT_OF_SCOPE/);
    assert.doesNotMatch(result.stderr, /JOB_MEMORY_EXHAUSTED/);
  });
});

describe("nibfin route when the writer check cannot read GitHub", () => {
  const permission = "GET /repos/acme/app/collaborators/ann/permission";
  const refusedRead = failure(403, "Resource not accessible by integration");
  const byWriter = (job: Record<string, unknown> = {}) => {
    const t = routeDeps({ labels: ["scope"] });
    t.deps.env = jobEnv({ unconditional: false, writers: ["ann"], ...job });
    t.issues.github.routes.set(permission, refusedRead);
    return t;
  };

  it("adds pending with the original cause on the Issue", async () => {
    const t = byWriter();
    const result = await capture([...route, "--issue", "1"], t.deps);
    assert.equal(result.code, 1);
    assert.match(result.stdout, /Added pending to acme\/app#1/);
    assert.ok(t.issues.main.labels.includes("pending"));
    const [comment] = t.issues.marked("pending");
    assert.match(comment.body, /- Code: `GITHUB_READ_FAILED`/);
    assert.match(
      comment.body,
      /ann.*read failed \(HTTP 403: Resource not accessible by integration\)/,
    );
    assert.match(comment.body, /This looks temporary/);
    assert.match(comment.body, /Remove the `pending` label to continue\./);
    assert.deepEqual(t.host.wakes, []);
  });

  it("shows both causes when pending cannot be written either", async () => {
    const t = byWriter();
    t.issues.github.routes.set(
      "POST /repos/acme/app/issues/1/comments",
      failure(502, "Bad Gateway"),
    );
    const result = await capture([...route, "--issue", "1"], t.deps);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /HTTP 403: Resource not accessible by integration/);
    assert.match(result.stderr, /could not add pending: .*HTTP 502: Bad Gateway/);
    assert.ok(!t.issues.main.labels.includes("pending"));
  });

  it("writes nothing for a commit, which names no Issue", async () => {
    const sha = "a".repeat(40);
    const t = byWriter({ issue: undefined, sha });
    const result = await capture([...route, "--sha", sha], t.deps);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /HTTP 403: Resource not accessible by integration/);
    assert.deepEqual(t.issues.github.writes(), []);
  });
});

describe("nibfin route --issue deletes a closed Issue's branches", () => {
  const branches = ["nibfin/issue-1", "nibfin/issue-1-cd-1"];

  function closedDelivered() {
    const t = routeDeps({ state: "closed", labels: ["scope", "shaped", "delivered"] });
    seedComment(t.issues, t.issues.main, "<!-- nibfin:delivered -->\nDelivered.");
    return { ...t, branches: fakeBranches(t.issues.github, branches) };
  }

  it("deletes them, then still dispatches the closed delivered Issue", async () => {
    const t = closedDelivered();
    const result = await capture([...route, "--issue", "1"], t.deps);
    assert.equal(result.code, 0);
    assert.deepEqual(t.branches.deleted, branches);
    assert.deepEqual(t.host.wakes, [
      staged(1, "finish", 5),
    ]);
    const writes = t.issues.github.writes().map((call) => call.method);
    assert.deepEqual(writes, ["DELETE", "DELETE"]);
    assert.match(result.stdout, /^acme\/app#1: deleted branch nibfin\/issue-1\n/);
  });

  it("deletes them for a closed Issue with nothing to run", async () => {
    const t = routeDeps({ state: "closed", labels: ["scope", "pause", "pending"] });
    const deleted = fakeBranches(t.issues.github, branches);
    const result = await capture([...route, "--issue", "1"], t.deps);
    assert.equal(result.code, 0);
    assert.deepEqual(deleted.deleted, branches);
    assert.match(result.stdout, /nothing to run \(ineligible \(closed\)\)\n$/);
  });

  it("adds pending and dispatches nothing when a delete fails", async () => {
    const t = closedDelivered();
    const path = "/repos/acme/app/git/refs/heads/nibfin/issue-1-cd-1";
    t.issues.github.routes.set(`DELETE ${path}`, failure(422));
    const result = await capture([...route, "--issue", "1"], t.deps);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /GITHUB_WRITE_REJECTED: delete branch acme\/app:/);
    assert.ok(t.issues.main.labels.includes("pending"));
    assert.deepEqual(t.host.wakes, []);
  });

  it("deletes nothing for an open Issue", async () => {
    const t = routeDeps({ labels: ["scope"] });
    const kept = fakeBranches(t.issues.github, branches);
    const result = await capture([...route, "--issue", "1"], t.deps);
    assert.equal(result.code, 0);
    assert.deepEqual(kept.deleted, []);
    assert.equal(t.host.wakes.length, 1);
  });
});

describe("nibfin route --sha", () => {
  const head = "abcdef1".padStart(40, "0");
  const bySha = [...route, "--sha", head];

  /** The route job of commit `head` on `t`. */
  function commitJob(overrides: Partial<FakeIssue> = {}) {
    const t = routeDeps(overrides);
    t.deps.env = jobEnv({ issue: undefined, sha: head });
    return t;
  }

  /**
   * Commit `head`: GitHub associates `associated` with it; `merged` also merged to
   * it (the base did not move).
   */
  function commitOf(t: ReturnType<typeof routeDeps>, associated: number, merged = 0) {
    const { routes } = t.issues.github;
    const pulls = [pull(9, { head: `nibfin/issue-${associated}`, merged: true })];
    routes.set(`GET /repos/acme/app/commits/${head}/pulls`, paged(pulls));
    routes.set(`GET /repos/acme/app/git/commits/${head}`, {
      data: { sha: head, committer: { date: "2026-11-26T19:34:27Z" } },
    });
    const listed = [10, 9].map((number) => {
      const issue = number === 9 ? associated : merged;
      const options = { head: `nibfin/issue-${issue}`, merged: true, mergeSha: head };
      return { ...pull(number, options), updated_at: "2026-11-26T19:35:00Z" };
    });
    routes.set(
      "GET /repos/acme/app/pulls",
      paged(merged === 0 ? listed.slice(1) : listed),
    );
    routes.set("GET /repos/acme/app/activity", { data: [] });
    if (merged !== 0) {
      routeIssue(t.issues.github, fakeIssue({ number: merged }), []);
    }
  }

  const wakesOf = (t: ReturnType<typeof routeDeps>) =>
    t.host.wakes.map(({ issue, stage }) => [issue, stage]);

  it("wakes the route of a commit's Issue", async () => {
    const t = commitJob();
    commitOf(t, 1);
    const result = await capture(bySha, t.deps);
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(wakesOf(t), [[1, "route"]]);
  });

  it("wakes one route job per Issue merged to the commit", async () => {
    const t = commitJob();
    commitOf(t, 1, 2);
    const result = await capture(bySha, t.deps);
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(wakesOf(t), [
      [1, "route"],
      [2, "route"],
    ]);
  });

  it("still wakes the other Issues when one wake fails", async () => {
    const t = commitJob();
    commitOf(t, 1, 2);
    t.socket.answer = (body) => (body.issue === 1 ? refused : queued);
    const result = await capture(bySha, t.deps);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /HOST_WAKE_OUT_OF_SCOPE/);
    assert.ok(t.issues.main.labels.includes("pending"));
    assert.deepEqual(wakesOf(t), [
      [1, "route"],
      [2, "route"],
    ]);
    assert.match(result.stdout, /Sent acme\/app#2 · route to the Worker/);
  });

  it("fails without pending while the Issue is unknown", async () => {
    const t = commitJob();
    const path = `GET /repos/acme/app/commits/${head}/pulls`;
    t.issues.github.routes.set(path, failure(500));
    const result = await capture(bySha, t.deps);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /^nibfin: GITHUB_READ_FAILED: /);
    assert.deepEqual(t.issues.github.writes(), []);
  });

  it("adds pending to the commit's Issue when the waiter walk fails", async () => {
    const t = commitJob();
    commitOf(t, 1);
    t.issues.github.routes.set("GET /repos/acme/app/actions/runs", failure(500));
    const result = await capture(bySha, t.deps);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /GITHUB_READ_FAILED/);
    assert.ok(t.issues.main.labels.includes("pending"));
    assert.deepEqual(wakesOf(t), [[1, "route"]]);
  });

  it("fails without pending when the walk of a commit of no Issue fails", async () => {
    const t = commitJob();
    const { routes } = t.issues.github;
    routes.set(`GET /repos/acme/app/commits/${head}/pulls`, paged([]));
    routes.set(`GET /repos/acme/app/git/commits/${head}`, {
      data: { sha: head, committer: { date: "2026-11-26T19:34:27Z" } },
    });
    routes.set("GET /repos/acme/app/pulls", paged([]));
    routes.set("GET /repos/acme/app/activity", { data: [] });
    routes.set("GET /repos/acme/app/actions/runs", failure(500));
    const result = await capture(bySha, t.deps);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /GITHUB_READ_FAILED/);
    assert.deepEqual(t.issues.github.writes(), []);
  });
});

describe("nibfin route input", () => {
  it("reads the target, the token and the job", () => {
    const sha = "a".repeat(40);
    const env = jobEnv({ issue: undefined, sha });
    const input = readRouteInput(["--repo", "acme/app", "--sha", sha], env);
    assert.deepEqual(input, {
      repo: { owner: "acme", repo: "app" },
      target: { sha },
      token: fakeToken,
      route: workerRoute({ issue: undefined, sha }),
    });
  });

  for (const [name, args, change, message] of [
    ["an unknown option", ["--force", "1"], {}, '"--force" is not a known option'],
    ["a missing value", ["--repo"], {}, "--repo needs a value"],
    ["an option as value", ["--repo", "--issue"], {}, "--repo needs a value"],
    [
      "a repeated option",
      ["--repo", "a/b", "--repo", "a/c", "--issue", "1"],
      {},
      "--repo is given more than once",
    ],
    [
      "no target",
      ["--repo", "a/b"],
      {},
      "exactly one of --issue and --sha is needed",
    ],
    [
      "two targets",
      ["--repo", "a/b", "--issue", "1", "--sha", "abcdef1"],
      {},
      "exactly one of --issue and --sha is needed",
    ],
    [
      "a bad Issue",
      ["--repo", "a/b", "--issue", "x"],
      {},
      "--issue must be a positive integer",
    ],
    ["a bad SHA", ["--repo", "a/b", "--sha", "main"], {}, "--sha must be a commit SHA"],
    ["no repository", ["--issue", "1"], {}, "--repo is missing"],
    [
      "a branch",
      ["--repo", "a/b", "--branch", "main"],
      {},
      '"--branch" is not a known option',
    ],
    [
      "no token",
      ["--repo", "a/b", "--issue", "1"],
      { NIBFIN_GITHUB_TOKEN: undefined },
      "NIBFIN_GITHUB_TOKEN is missing",
    ],
    [
      "no job",
      ["--repo", "a/b", "--issue", "1"],
      { NIBFIN_JOB: undefined },
      "NIBFIN_JOB is missing",
    ],
  ] as const) {
    it(`rejects ${name} without a GitHub call`, async () => {
      const t = routeDeps();
      t.deps.env = { ...jobEnv(), ...change };
      const result = await capture(["route", ...args], t.deps);
      assert.deepEqual(result, {
        code: 1,
        stdout: "",
        stderr: `nibfin: STAGE_INPUT_INVALID: ${message}\n`,
      });
      assert.deepEqual(t.tokens, []);
    });
  }

  it("connects through the job's socket by default", async () => {
    const t = routeDeps({ labels: ["scope"] });
    t.deps.env = { ...jobEnv(), NIBFIN_HOST_SOCKET: "/nonexistent/host.sock" };
    delete t.deps.connectJob;
    const result = await capture([...route, "--issue", "1"], t.deps);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /HOST_SOCKET_UNREACHABLE/);
    assert.deepEqual(t.issues.github.calls, []);
  });

  it("fails when the job cannot connect", async () => {
    const t = routeDeps();
    t.deps.connectJob = () =>
      Promise.reject(new GitHubError("GITHUB_READ_FAILED", "read user", new Error()));
    const result = await capture([...route, "--issue", "1"], t.deps);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /GITHUB_READ_FAILED: read user/);
  });
});

describe("nibfin route --issue runs the repair stage", () => {
  const instant = {
    now: () => Date.parse("2026-11-27T12:00:00Z"),
    sleep: () => Promise.resolve(),
    jobStart: Date.parse("2026-11-27T12:00:00Z"),
  };

  /** An Issue with `scope` that stopped on `error`, with the test clock. */
  async function stopped(error: unknown, overrides: Partial<FakeIssue> = {}) {
    const t = routeDeps({ labels: ["scope"], ...overrides });
    t.deps.clock = instant;
    const issue = { owner: "acme", repo: "app", number: 1 };
    const url = "job 800";
    await requestPerson(t.issues.github.client, issue, error, url);
    return t;
  }

  it("removes pending from a temporary stop and dispatches once more", async () => {
    const t = await stopped(new StageError("STAGE_GIT_FAILED", "git failed"));
    const result = await capture([...route, "--issue", "1"], t.deps);
    assert.equal(result.code, 0);
    assert.ok(!t.issues.main.labels.includes("pending"));
    assert.deepEqual(t.host.wakes, [
      staged(1, "shape", 5),
    ]);
    const lines = result.stdout.split("\n");
    assert.equal(lines[0], "acme/app#1: repair (new)");
    assert.equal(lines[1], "acme/app#1: repair: external temporary problem, retry");
    assert.match(result.stdout, /Sent acme\/app#1 · shape to the Worker/);
    assert.match(t.issues.marked("repair")[0].body, /status=repairing action=retry/);
  });

  it("logs nothing to run when the released Issue has nothing to dispatch", async () => {
    const t = await stopped(new StageError("STAGE_GIT_FAILED", "x"), { assignees: [] });
    const result = await capture([...route, "--issue", "1"], t.deps);
    assert.equal(result.code, 0);
    assert.ok(!t.issues.main.labels.includes("pending"));
    assert.deepEqual(t.host.wakes, []);
    assert.match(
      result.stdout,
      /acme\/app#1: nothing to run \(ineligible \(no-assignee\)\)\n$/,
    );
  });

  it("keeps pending and names the repair stage when it fails (R4.50)", async () => {
    const t = await stopped(new StageError("STAGE_GIT_FAILED", "x"));
    t.issues.github.routes.set("DELETE /repos/acme/app/issues/1/labels/pending", {
      data: [{ name: "pending" }],
    });
    const result = await capture([...route, "--issue", "1"], t.deps);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /^nibfin: GITHUB_WRITE_UNCONFIRMED: remove pending/);
    assert.match(result.stdout, /Added pending to acme\/app#1/);
    assert.ok(t.issues.main.labels.includes("pending"));
    const [pending] = t.issues.marked("pending");
    assert.match(
      pending.body,
      /- Code: `GITHUB_WRITE_UNCONFIRMED`\n- Run: .*\n- Stage: `repair`\n/,
    );
    assert.deepEqual(t.host.wakes, []);
    // The repair stage does not start again for that stop.
    freshReads(t.issues.github.client);
    const writes = t.issues.github.writes().length;
    const again = await capture([...route, "--issue", "1"], t.deps);
    assert.equal(again.code, 0);
    assert.equal(again.stdout, "acme/app#1: nothing to run (ineligible (pending))\n");
    assert.equal(t.issues.github.writes().length, writes);
  });

  it("leaves a paused Issue alone", async () => {
    const t = await stopped(new StageError("STAGE_GIT_FAILED", "x"));
    t.issues.main.labels.push("pause");
    freshReads(t.issues.github.client);
    const result = await capture([...route, "--issue", "1"], t.deps);
    assert.equal(result.stdout, "acme/app#1: nothing to run (ineligible (paused))\n");
    assert.deepEqual(t.issues.marked("repair"), []);
  });
});

describe("nibfin route --issue with an invalid .nibfin/settings.json", () => {
  const configPath = "GET /repos/acme/app/contents/.nibfin/settings.json";

  /** An Issue with `scope` stopped on `error`, with invalid settings. */
  async function stoppedInvalid(error: unknown, overrides: Partial<FakeIssue> = {}) {
    const t = routeDeps({ labels: ["scope"], ...overrides });
    const issue = { owner: "acme", repo: "app", number: 1 };
    await requestPerson(t.issues.github.client, issue, error, "job 800");
    t.issues.github.routes.set(configPath, configFile(`{"tools": 1}`));
    freshReads(t.issues.github.client);
    return t;
  }

  const invalid = () =>
    new ConfigError("CONFIG_INVALID", `${configFileName} is invalid: x`);

  it("still reads the title a repair wake carries", async () => {
    const t = await stoppedInvalid(invalid());
    const repo = { owner: "acme", repo: "app" };
    const state = await readRoute(t.issues.github.client, repo, 1, () => undefined);
    assert.equal(state.title, "Add the widget");
    assert.notEqual(state.repair, null);
  });

  it("writes the CONFIG_INVALID record and keeps pending, then stays quiet", async () => {
    const t = await stoppedInvalid(invalid());
    const result = await capture([...route, "--issue", "1"], t.deps);
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(t.host.wakes, []);
    assert.ok(t.issues.main.labels.includes("pending"));
    const [record] = t.issues.marked("repair");
    assert.match(record.body, /- Category: F, operation or manual action/);
    assert.match(record.body, /gh nibfin resume 1/);
    assert.match(record.body, /\.nibfin\/settings\.json is invalid/);
    assert.equal(t.issues.marked("pending").length, 1);
    const before = record.body;
    const writes = t.issues.github.writes().length;
    freshReads(t.issues.github.client);
    const again = await capture([...route, "--issue", "1"], t.deps);
    assert.equal(again.code, 0, again.stderr);
    assert.equal(t.issues.marked("repair")[0].body, before);
    assert.equal(t.issues.marked("pending").length, 1);
    assert.equal(t.issues.github.writes().length, writes);
  });

  it("still refuses a pending Issue with another code", async () => {
    const t = await stoppedInvalid(new StageError("STAGE_GIT_FAILED", "git failed"));
    const result = await capture([...route, "--issue", "1"], t.deps);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /CONFIG_INVALID/);
    assert.deepEqual(t.issues.marked("repair"), []);
    assert.deepEqual(t.host.wakes, []);
  });

  it("still refuses an Issue without pending and a paused one", async () => {
    for (const labels of [["scope"], ["scope", "pause", "pending"]]) {
      const t = routeDeps({ labels });
      t.issues.github.routes.set(configPath, configFile(`{"tools": 1}`));
      const result = await capture([...route, "--issue", "1"], t.deps);
      assert.equal(result.code, 1);
      assert.match(result.stderr, /CONFIG_INVALID/);
      assert.deepEqual(t.issues.marked("repair"), []);
    }
  });

  it("does not swallow a failed GitHub read of the delivery mode", async () => {
    const t = routeDeps({ labels: ["scope", "pending"] });
    t.issues.github.routes.set(configPath, failure(500));
    const result = await capture([...route, "--issue", "1"], t.deps);
    assert.equal(result.code, 1);
    assert.doesNotMatch(result.stderr, /CONFIG_INVALID/);
    assert.deepEqual(t.issues.marked("repair"), []);
  });
});

describe("nibfin route --issue hands undecided stops to the repair agent (#778)", () => {
  const issue = { owner: "acme", repo: "app", number: 1 };
  const blocked = () => new StageError("STAGE_BLOCKED", "Shape is blocked");

  async function stopped(overrides: Partial<FakeIssue> = {}) {
    const t = routeDeps({ labels: ["scope"], ...overrides });
    const url = "job 800";
    await requestPerson(t.issues.github.client, issue, blocked(), url);
    return t;
  }

  /** What the Dashboard shows for the Issue (R9.52), from the fakes' state. */
  function status(t: ReturnType<typeof routeDeps>) {
    const [pending] = t.issues.marked("pending");
    const [record] = t.issues.marked("repair");
    const removed = (t.issues.main.events ?? []).filter(
      (event) => event.event === "unlabeled" && event.label?.name === "pending",
    );
    const input = {
      hasPendingLabel: t.issues.main.labels.includes("pending"),
      pendingComment:
        pending === undefined
          ? null
          : { body: pending.body, updatedAt: pending.updatedAt! },
      lastUnlabeledPendingAt: removed.at(-1)?.created_at ?? null,
      record: record === undefined ? null : parseRepairRecord(record.body),
    };
    // A record that covers the current cause comment shows its status; otherwise
    // the Issue needs a person.
    return recordApplies(input) ? input.record!.status : "needs-person";
  }

  async function route(t: ReturnType<typeof routeDeps>) {
    freshReads(t.issues.github.client);
    return capture([...route1], t.deps);
  }
  const route1 = ["route", "--repo", "acme/app", "--issue", "1"];

  it("writes the agent record, then dispatches the repair stage", async () => {
    const t = await stopped();
    const result = await route(t);
    assert.equal(result.code, 0);
    assert.deepEqual(t.host.wakes, [staged(1, "repair", 5)]);
    assert.deepEqual(result.stdout.split("\n"), [
      "acme/app#1: repair (new)",
      "acme/app#1: repair: being classified, agent",
      "Sent acme/app#1 · repair to the Worker: queued as job j-1",
      "",
    ]);
    assert.match(t.issues.marked("repair")[0].body, /status=repairing action=agent/);
    assert.ok(t.issues.main.labels.includes("pending"));
    assert.equal(status(t), "repairing");
  });

  it("advises when there is no Assignee to run the repair agent", async () => {
    const t = await stopped({ assignees: [] });
    const result = await route(t);
    assert.equal(result.code, 0);
    assert.deepEqual(t.host.wakes, []);
    const [record] = t.issues.marked("repair");
    assert.match(record.body, /status=needs-person action=advice/);
    assert.match(record.body,
      /No Nibfin station of an Assignee can run the repair agent/);
    assert.equal(status(t), "needs-person");
  });

  it("ends the stop when the repair Job ended without a result (R4.50)", async () => {
    const t = await stopped();
    await route(t);
    assert.equal(t.host.wakes.length, 1);
    // The repair job ended without writing; the next wake finds its record.
    const result = await route(t);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /STAGE_REPAIR_ENDED: The repair Job for this stop ended/);
    const [pending] = t.issues.marked("pending");
    assert.match(
      pending.body,
      /- Code: `STAGE_REPAIR_ENDED`\n- Run: .*\n- Stage: `repair`\n/,
    );
    assert.ok(t.issues.main.labels.includes("pending"));
    assert.equal(t.host.wakes.length, 1);
    assert.equal(status(t), "needs-person");
    // Repair does not start again for that stop.
    const writes = t.issues.github.writes().length;
    const again = await route(t);
    assert.equal(again.code, 0);
    assert.equal(again.stdout, "acme/app#1: nothing to run (ineligible (pending))\n");
    assert.equal(t.issues.github.writes().length, writes);
  });

  it("sends a failed repair dispatch to R4.50", async () => {
    const t = await stopped();
    t.socket.answer = () => refused;
    const result = await route(t);
    assert.equal(result.code, 1);
    assert.match(t.issues.marked("pending")[0].body, /- Stage: `repair`/);
  });
});

describe("nibfin route --issue with a blocker closed without delivered", () => {
  const notPlanned = () =>
    fakeIssue({ number: 2, state: "closed", labels: ["scope"], assignees: [] });
  const open = () => fakeIssue({ number: 3, labels: ["scope"] });
  const delivered = () =>
    fakeIssue({ number: 4, state: "closed", labels: ["scope", "delivered"] });

  /** The route job of acme/app#1 that names its first Assignee. */
  function ownJob(overrides: Partial<FakeIssue>, blockers: FakeIssue[]) {
    const t = routeDeps(overrides, blockers);
    t.deps.env = jobEnv({ assignee: 5 });
    return t;
  }

  it("adds pending with a comment that names that blocker", async () => {
    const t = ownJob({ labels: ["scope"] }, [notPlanned(), open(), delivered()]);
    const result = await capture([...route, "--issue", "1"], t.deps);
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(t.host.wakes, []);
    assert.ok(t.issues.main.labels.includes("pending"));
    const [comment] = t.issues.marked("pending");
    assert.match(comment.body, /- Code: `STAGE_BLOCKER_UNDELIVERED`/);
    const url = "https://github.com/acme/app/issues/2";
    assert.ok(comment.body.includes(`Blocked by ${url}.`));
    assert.match(comment.body, /This blocker is closed without `delivered`/);
    assert.doesNotMatch(comment.body, /issues\/[34]/);
    assert.match(
      result.stdout,
      /acme\/app#1: added pending, https:\/\/github.com\/acme\/app\/issues\/2 closed/,
    );
  });

  it("names every such blocker", async () => {
    const other = { ...notPlanned(), number: 5 };
    const t = ownJob({ labels: ["request"] }, [notPlanned(), other]);
    const result = await capture([...route, "--issue", "1"], t.deps);
    assert.equal(result.code, 0, result.stderr);
    const [comment] = t.issues.marked("pending");
    assert.ok(comment.body.includes("issues/2, https://github.com/acme/app/issues/5."));
    assert.match(comment.body, /These blockers are closed/);
  });

  it("writes nothing while every blocker may still clear", async () => {
    const t = routeDeps({ labels: ["scope"] }, [open(), delivered()]);
    const result = await capture([...route, "--issue", "1"], t.deps);
    assert.equal(result.code, 0);
    assert.deepEqual(t.issues.github.writes(), []);
    assert.match(result.stdout, /nothing to run \(ineligible \(blocked\)/);
  });

  it("only logs it for an Issue with no Assignee", async () => {
    const t = routeDeps({ labels: ["scope"], assignees: [] }, [notPlanned()]);
    const result = await capture([...route, "--issue", "1"], t.deps);
    assert.equal(result.code, 0);
    assert.deepEqual(t.issues.github.writes(), []);
    assert.match(
      result.stdout,
      /issues\/2 closed without delivered; no Assignee, so nothing is written/,
    );
  });

  it("writes nothing when the Worker does not serve the first Assignee", async () => {
    const t = routeDeps({ labels: ["scope"] }, [notPlanned()]);
    t.socket.answer = () => ignored;
    const result = await capture([...route, "--issue", "1"], t.deps);
    assert.equal(result.code, 0);
    assert.deepEqual(t.issues.github.writes(), []);
    assert.deepEqual(t.host.wakes, [wake(1, "route", 5)]);
  });

  it("leaves a paused Issue alone", async () => {
    const t = routeDeps({ labels: ["scope", "pause"] }, [notPlanned()]);
    const result = await capture([...route, "--issue", "1"], t.deps);
    assert.equal(result.code, 0);
    assert.deepEqual(t.issues.github.writes(), []);
  });

  it("follows the failure path when the stop cannot be written", async () => {
    const t = ownJob({ labels: ["scope"] }, [notPlanned()]);
    t.issues.github.routes.set("POST /repos/acme/app/issues/1/labels", failure(500));
    const result = await capture([...route, "--issue", "1"], t.deps);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /add labels|GITHUB_WRITE/);
  });
});

describe("nibfin route --issue for an Issue closed without delivery", () => {
  function closedBlocking(labels: string[]) {
    const t = routeDeps({ state: "closed", labels });
    const blocked = (number: number, state: "open" | "closed", owner = "acme") =>
      issueJson(number, { owner, repo: owner === "acme" ? "app" : "lib", state });
    t.issues.github.routes.set(
      "GET /repos/acme/app/issues/1/dependencies/blocking",
      paged([blocked(2, "open"), blocked(3, "closed"), blocked(4, "open", "other")]),
    );
    const path = "GET /repos/acme/app/issues/1";
    const read = t.issues.github.routes.get(path) as Handler;
    t.issues.github.routes.set(path, async (request) => {
      const answer = await read(request);
      const summary = { total_blocked_by: 0, total_blocking: 3 };
      const data = { ...(answer.data as object), issue_dependencies_summary: summary };
      return { ...answer, data };
    });
    return t;
  }

  it("wakes the open Issues it blocks, in their repositories", async () => {
    const t = closedBlocking(["scope"]);
    const result = await capture([...route, "--issue", "1"], t.deps);
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(t.host.wakes, [
      wake(2, "route"),
      { repo: "other/lib", issue: 4, stage: "route" },
    ]);
  });

  it("wakes them for a manual Issue delivered by hand, writing nothing", async () => {
    for (const assignees of [[{ id: 5, login: "taco" }], []]) {
      const t = closedBlocking(["delivered"]);
      t.issues.main.assignees = assignees;
      const result = await capture([...route, "--issue", "1"], t.deps);
      assert.equal(result.code, 0, result.stderr);
      assert.deepEqual(t.host.wakes, [
        wake(2, "route"),
        { repo: "other/lib", issue: 4, stage: "route" },
      ]);
      assert.deepEqual(t.issues.github.writes(), []);
    }
  });

  it("sets pending on it when the blocking list cannot be read", async () => {
    const t = closedBlocking(["request"]);
    t.issues.github.routes.set(
      "GET /repos/acme/app/issues/1/dependencies/blocking",
      failure(500),
    );
    const result = await capture([...route, "--issue", "1"], t.deps);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /GITHUB_READ_FAILED: read blocking of acme\/app#1/);
    assert.deepEqual(t.host.wakes, []);
  });
});
