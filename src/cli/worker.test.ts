import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { describe, it } from "node:test";
import { testRoot } from "../agent/fake-cli.test.ts";
import {
  fakeGitHub,
  rejection,
  testClientOptions,
} from "../github/fake-github.test.ts";
import type { ActingClient } from "../github/index.ts";
import { consentBody, consentCommentKey } from "../route/consent.ts";
import { fakeIssue, fakeIssues, jobContext } from "../stages/fake-job.test.ts";
import {
  fakeHost,
  jobId,
  socketPath,
  workerEnv,
  workerRoute,
} from "../stages/fake-worker.test.ts";
import type { FinishContext, JobContext } from "../stages/index.ts";
import { fixedToken } from "../stages/job-token.ts";
import { capture } from "./fake-io.test.ts";
import { rerouteAfterRepair, type RunDeps } from "./run.ts";
import {
  askWorkerConsent,
  connectJobWith,
  hasWriteSource,
  workerScope,
} from "./worker.ts";

const repo = { owner: "acme", repo: "app" };
const issueRef = { ...repo, number: 1 };
const bot = { login: "nibfin-app[bot]", id: 900 };
const later = new Date(Date.now() + 60 * 60 * 1000).toISOString();

/** A fetch that answers `GET /apps/nibfin-app` with an organization's App. */
function appOptions() {
  const fetch = (input: string | URL) => {
    const url = new URL(input);
    const body = { slug: "nibfin-app", owner: { id: 3, type: "Organization" } };
    const response = new Response(JSON.stringify(body), {
      headers: { "content-type": "application/json" },
    });
    Object.defineProperty(response, "url", { value: url.href });
    return Promise.resolve(response);
  };
  return testClientOptions(fetch);
}

const tokenAnswer = (login = bot.login) => () =>
  Promise.resolve({
    status: 200,
    body: { token: "ghs_job", expires_at: later, bot: { ...bot, login } },
  });

describe("connectJobWith", () => {
  it("connects as the token answer's bot with the job's commit signal", async () => {
    const route = workerRoute({ reason: `commit:${"a".repeat(40)}` });
    const connect = connectJobWith(tokenAnswer(), appOptions());
    const { client, tokens } = await connect(route, "ghs_env", () => {});
    assert.deepEqual(client.actor, bot);
    assert.deepEqual(client.ownAuthors, [900]);
    assert.deepEqual(client.cd, { kind: "worker", seenCommit: "a".repeat(40) });
    assert.equal(tokens.redact("ghs_env ghs_job"), "*** ***");
  });

  it("carries no commit signal without one", async () => {
    const connect = connectJobWith(tokenAnswer("NIBFIN-APP[bot]"), appOptions());
    const { client } = await connect(workerRoute(), "ghs_env", () => {});
    assert.deepEqual(client.cd, { kind: "worker" });
  });

  it("refuses a token answer for another bot", async () => {
    const connect = connectJobWith(tokenAnswer("other[bot]"));
    const error = await rejection(connect(workerRoute(), "ghs_env", () => {}));
    assert.equal((error as { code: string }).code, "STAGE_INPUT_INVALID");
    assert.equal(
      (error as Error).message,
      "NIBFIN_GITHUB_BOT differs from the bot the job's token answer names",
    );
  });

  it("uses the real job socket by default", async () => {
    const connect = connectJobWith();
    const error = await rejection(connect(workerRoute(), "ghs_env", () => {}));
    assert.equal((error as { code: string }).code, "HOST_SOCKET_UNREACHABLE");
  });
});

describe("hasWriteSource", () => {
  it("accepts an unconditional job without reading", async () => {
    const github = fakeGitHub();
    assert.equal(await hasWriteSource(workerRoute(), github.client, repo), true);
    assert.equal(github.calls.length, 0);
  });

  it("needs one writer with write access or an App bot", async () => {
    const github = fakeGitHub({
      "GET /repos/acme/app/collaborators/ann/permission": {
        data: { permission: "admin" },
      },
    });
    const route = (writers: string[]) => workerRoute({ unconditional: false, writers });
    assert.equal(await hasWriteSource(route([]), github.client, repo), false);
    assert.equal(await hasWriteSource(route(["bob"]), github.client, repo), false);
    assert.equal(await hasWriteSource(route(["bob", "ann"]), github.client, repo), true);
    assert.equal(await hasWriteSource(route(["x[bot]"]), github.client, repo), true);
  });
});

/** An Issue on a fake GitHub whose repository is owned by user 5. */
function consentWorld(assignees: Array<{ id: number; login: string }>) {
  const issues = fakeIssues(fakeIssue({ assignees, labels: ["scope", "shaped"] }));
  issues.github.routes.set("GET /repos/acme/app", {
    data: { default_branch: "main", owner: { id: 5, login: "taco" } },
  });
  const logs: string[] = [];
  const log = (line: string) => logs.push(line);
  const scope = workerScope(workerRoute(), issues.github.client, log);
  return { issues, logs, scope };
}

describe("askWorkerConsent", () => {
  it("asks nothing without an Assignee or for the owner", async () => {
    for (const assignees of [[], [{ id: 5, login: "taco" }, { id: 7, login: "ann" }]]) {
      const { issues, scope } = consentWorld(assignees);
      assert.equal(await askWorkerConsent(scope, issueRef), false);
      assert.deepEqual(issues.github.writes(), []);
    }
  });

  it("asks only the first Assignee once, in the Worker's wording", async () => {
    const { issues, scope, logs } = consentWorld([
      { id: 7, login: "ann" },
      { id: 8, login: "bob" },
    ]);
    assert.equal(await askWorkerConsent(scope, issueRef), true);
    assert.ok(issues.main.labels.includes("pause"));
    const asked = issues.marked(consentCommentKey(7));
    assert.equal(asked.length, 1);
    assert.match(asked[0].body, /on the hosts of its first Assignee\./);
    assert.equal(asked[0].body.endsWith(consentBody("ann", "worker")), true);
    assert.deepEqual(issues.marked(consentCommentKey(8)), []);
    assert.match(logs.join("\n"), /consent of Assignee\(s\) 7; nothing dispatched/);
    assert.equal(await askWorkerConsent(scope, issueRef), false);
  });
});

describe("nibfin run under the Worker route", () => {
  const finishArgs = ["run", "--stage", "finish", "--repo", "acme/app", "--issue", "1"];

  function finishDeps(
    assignees: Array<{ id: number; login: string }>,
    outcome: (context: FinishContext) => Promise<number> = () => Promise.resolve(0),
  ) {
    const world = consentWorld(assignees);
    const { client } = world.issues.github;
    const host = fakeHost();
    const seen: { context?: FinishContext } = {};
    const deps: RunDeps = {
      env: workerEnv({ stage: "finish" }),
      connect: () => Promise.reject(new Error("the Actions connect is not used")),
      connectJob: () => Promise.resolve({ client, tokens: fixedToken("ghs_job") }),
      post: host.post,
      stages: {
        scope: () => Promise.reject(new Error("not this stage")),
        shape: () => Promise.reject(new Error("not this stage")),
        deliver: () => Promise.reject(new Error("not this stage")),
        review: () => Promise.reject(new Error("not this stage")),
        repair: () => Promise.reject(new Error("not this stage")),
        finish: (context, given: ActingClient) => {
          assert.equal(given, client);
          seen.context = context;
          return outcome(context);
        },
      },
    };
    return { ...world, host, deps, seen };
  }

  it("connects through the job and gives the stage the token source", async () => {
    const t = finishDeps([{ id: 5, login: "taco" }]);
    const result = await capture(finishArgs, t.deps);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(t.seen.context?.route?.kind, "worker");
    assert.equal(await t.seen.context?.tokens?.current(), "ghs_job");
    assert.match(result.stdout, /NIBFIN_NEXT_FILE is not set; nothing is dispatched/);
  });

  it("asks for consent and stops before the stage", async () => {
    const t = finishDeps([{ id: 7, login: "ann" }]);
    const result = await capture(finishArgs, t.deps);
    assert.equal(result.code, 0);
    assert.equal(t.seen.context, undefined);
    assert.equal(t.issues.marked(consentCommentKey(7)).length, 1);
  });

  it("names the job in the pending comment of a failure", async () => {
    const t = finishDeps([{ id: 5, login: "taco" }], () =>
      Promise.reject(new Error("broken")),
    );
    const result = await capture(finishArgs, t.deps);
    assert.equal(result.code, 1);
    assert.match(t.issues.marked("pending")[0].body, new RegExp(`- Run: job ${jobId}`));
  });

  it("continues through the Worker after the stage", async () => {
    await mkdir(testRoot, { recursive: true });
    const dir = await mkdtemp(join(testRoot, "next-"));
    try {
      const next = join(dir, "next.json");
      await writeFile(
        next,
        JSON.stringify({
          stage: null,
          reason: null,
          progressed: true,
          wake: [{ repo: "acme/lib", issue: 4 }],
        }),
      );
      const t = finishDeps([{ id: 5, login: "taco" }]);
      t.deps.env = { ...t.deps.env, NIBFIN_NEXT_FILE: next };
      const result = await capture(finishArgs, t.deps);
      assert.equal(result.code, 0, result.stdout + result.stderr);
      assert.deepEqual(t.host.wakes[0], { repo: "acme/lib", issue: 4, stage: "route" });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("connects through the real job socket by default", async () => {
    const t = finishDeps([{ id: 5, login: "taco" }]);
    delete t.deps.connectJob;
    const result = await capture(finishArgs, t.deps);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /HOST_SOCKET_UNREACHABLE/);
  });

  it("refuses an Actions variable together with the job", async () => {
    const t = finishDeps([{ id: 5, login: "taco" }]);
    t.deps.env = { ...t.deps.env, NIBFIN_RUN_REPO: "acme/runner" };
    const result = await capture(finishArgs, t.deps);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /NIBFIN_JOB cannot be set together with NIBFIN_RUN_REPO/);
  });

  it("checks an agent stage against the job", async () => {
    const t = finishDeps([{ id: 5, login: "taco" }]);
    t.deps.env = {
      ...workerEnv({ stage: "shape" }),
      NIBFIN_AGENT_HOME: "/login/claude",
      NIBFIN_WORKSPACE: "/nibfin-test-workspace",
      NIBFIN_TOOL_CACHE: "/cache",
    };
    const args = ["--repo", "acme/app", "--issue", "1", "--provider", "claude"];
    const wrong = await capture(["run", "--stage", "deliver", ...args], t.deps);
    assert.match(wrong.stderr, /--stage differs from NIBFIN_JOB/);
  });
});

describe("rerouteAfterRepair under the Worker route", () => {
  it("sends the Issue's route result to the Worker through the job socket", async () => {
    await mkdir(testRoot, { recursive: true });
    const dir = await mkdtemp(join(testRoot, "sock-"));
    const socket = join(dir, "host.sock");
    const bodies: unknown[] = [];
    const server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        bodies.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        response.writeHead(202);
        response.end(JSON.stringify({ state: "merged", id: "j-2" }));
      });
    });
    await new Promise<void>((resolve) => server.listen(socket, resolve));
    const write = process.stdout.write.bind(process.stdout);
    try {
      const issues = fakeIssues(fakeIssue({ labels: ["scope"] }));
      const route = { ...workerRoute({ stage: "repair" }), socket };
      const context: JobContext = { ...jobContext("/w"), route };
      process.stdout.write = () => true;
      await rerouteAfterRepair(context, issues.github.client);
    } finally {
      process.stdout.write = write;
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    }
    assert.deepEqual(bodies, [
      { repo: "acme/app", issue: 1, stage: "shape", assignee: 5 },
    ]);
    assert.notEqual(socket, socketPath);
  });
});
