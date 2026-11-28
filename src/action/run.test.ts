import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  failure,
  fakeGitHub,
  paged,
  rateLimitAnswer,
  rateLimitRoute,
  type Route,
  sequence,
} from "../github/fake-github.test.ts";
import {
  type ActingClient,
  freshReads,
  upsertMarkedComment,
} from "../github/index.ts";
import { dispatchPath, fakeRunner } from "../route/fake-runner.test.ts";
import { fakeIssue, fakeIssues } from "../stages/fake-job.test.ts";
import { readPendingCause, requestPerson } from "../stages/pending.ts";
import { StageError } from "../stages/errors.ts";
import { realWait } from "../github/retry.ts";
import { realPodman } from "./pull-image.ts";
import {
  amendmentNote,
  formatRepairRecord,
  pendingDigest,
} from "../stages/repair-record.ts";
import { type ActionDeps, defaultActionDeps, runAction } from "./run.ts";

const env = {
  INPUT_COMMAND: "job-failed",
  INPUT_TOKEN: "secret-token",
  INPUT_REPO: "acme/app",
  INPUT_ISSUE: "1",
  INPUT_STAGE: "deliver",
  GITHUB_REPOSITORY: "acme/runner",
  GITHUB_RUN_ID: "900",
};
const url = "https://github.com/acme/runner/actions/runs/900";

async function capture(deps: ActionDeps) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runAction(
    {
      stdout: { write: (text: string) => out.push(text) },
      stderr: { write: (text: string) => err.push(text) },
    },
    deps,
  );
  return { code, stdout: out.join(""), stderr: err.join("") };
}

/** Deps whose connect hands out `client` and logs one line through the Action's log. */
function depsFor(
  client: ActingClient,
  overrides: Record<string, string | undefined> = {},
  event = "{}",
) {
  const tokens: string[] = [];
  const deps: ActionDeps = {
    env: { ...env, ...overrides },
    connect: (token, log) => {
      tokens.push(token);
      log("GET /user");
      return Promise.resolve(client);
    },
    connectJob: (token) => {
      tokens.push(token);
      return Promise.resolve(client);
    },
    readFile: () => event,
    age: () => ({
      check: () => Promise.resolve(),
      encrypt: () => Promise.resolve("CIPHER\n"),
    }),
    podman: () => Promise.reject(new Error("podman is not part of this test")),
    wait: () => Promise.reject(new Error("waiting is not part of this test")),
  };
  return { deps, tokens };
}

describe("runAction job-failed", () => {
  it("adds pending with JOB_FAILED and exits 0", async () => {
    const issues = fakeIssues(fakeIssue({ labels: ["scope"] }));
    const { deps, tokens } = depsFor(issues.github.client);
    const result = await capture(deps);
    assert.deepEqual(result, {
      code: 0,
      stdout: "GET /user\nAdded pending to acme/app#1\n",
      stderr: "",
    });
    assert.deepEqual(tokens, ["secret-token"]);
    const [comment] = issues.marked("pending");
    const cause = readPendingCause(comment.body);
    assert.equal(cause.code, "JOB_FAILED");
    assert.equal(cause.run, url);
    assert.ok(comment.body.includes("The `deliver` Job failed"));
    assert.ok(issues.main.labels.includes("pending"));
  });

  it("adds pending with GITHUB_RATE_LIMITED while the limit is exhausted", async () => {
    const issues = fakeIssues(fakeIssue({ labels: ["scope"] }));
    // 2026-11-28T17:45:00Z
    const limited = rateLimitAnswer({ core: 0 }, 1795887900);
    issues.github.routes.set(rateLimitRoute, limited);
    const { deps } = depsFor(issues.github.client);
    const result = await capture(deps);
    assert.equal(result.code, 0);
    assert.equal(result.stdout, "GET /user\nAdded pending to acme/app#1\n");
    const [comment] = issues.marked("pending");
    const cause = readPendingCause(comment.body);
    assert.equal(cause.code, "GITHUB_RATE_LIMITED");
    assert.equal(cause.run, url);
    assert.equal(cause.temporary, true);
    assert.ok(
      comment.body.includes(
        "`core` rate limit was exhausted; it resets at `2026-11-28T17:45:00.000Z`",
      ),
    );
    assert.ok(issues.main.labels.includes("pending"));
  });

  it("still adds JOB_FAILED when the rate limit cannot be read", async () => {
    const issues = fakeIssues(fakeIssue({ labels: ["scope"] }));
    issues.github.routes.set(rateLimitRoute, failure(500));
    const { deps } = depsFor(issues.github.client);
    const result = await capture(deps);
    assert.equal(result.code, 0);
    assert.match(result.stdout, /\nCould not read the rate limit \(read the rate /);
    assert.equal(readPendingCause(issues.marked("pending")[0].body).code, "JOB_FAILED");
  });

  it("gives a rate-limited repair Job JOB_FAILED under an amend record", async () => {
    const issues = fakeIssues(fakeIssue({ labels: ["scope"] }));
    const error = new StageError("STAGE_GIT_FAILED", "git failed");
    const earlier = "https://github.com/acme/runner/actions/runs/800";
    await requestPerson(issues.github.client, issues.main, error, earlier);
    const [stop] = issues.marked("pending");
    const state = {
      for: pendingDigest(stop.body),
      status: "repairing" as const,
      action: "amend" as const,
      handled: [],
    };
    const text = { category: "x", reason: "x", evidence: "x", done: "x", advice: "x" };
    await upsertMarkedComment(
      issues.github.client,
      issues.main,
      "repair",
      formatRepairRecord(state, text),
    );
    freshReads(issues.github.client);
    issues.github.routes.set(rateLimitRoute, rateLimitAnswer({ core: 0 }));
    const { deps } = depsFor(issues.github.client, { INPUT_STAGE: "repair" });
    const result = await capture(deps);
    assert.equal(result.code, 0);
    assert.equal(result.stdout, "GET /user\nAdded pending to acme/app#1\n");
    assert.ok(!issues.github.calls.some((call) => call.path === "/rate_limit"));
    const [comment] = issues.marked("pending");
    const cause = readPendingCause(comment.body);
    assert.equal(cause.code, "JOB_FAILED");
    assert.equal(cause.fromRepair, true);
    assert.ok(comment.body.includes(amendmentNote));
  });

  it("leaves a standing stop as it is and exits 0", async () => {
    const issues = fakeIssues(fakeIssue({ labels: ["scope"] }));
    const error = new StageError("STAGE_GIT_FAILED", "git failed");
    await requestPerson(issues.github.client, issues.main, error, url);
    const { deps } = depsFor(issues.github.client);
    const result = await capture(deps);
    assert.equal(result.code, 0);
    assert.ok(
      result.stdout.endsWith("acme/app#1: Nibfin's stop stands; left as it is\n"),
    );
    assert.equal(
      readPendingCause(issues.marked("pending")[0].body).code,
      "STAGE_GIT_FAILED",
    );
  });

  it("exits 1 with the failure when GitHub cannot be written", async () => {
    const issues = fakeIssues(fakeIssue({ labels: ["scope"] }));
    issues.github.routes.set(
      "POST /repos/acme/app/issues/1/comments",
      sequence(failure(500), failure(500), failure(500), failure(500)),
    );
    const { deps } = depsFor(issues.github.client);
    const result = await capture(deps);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /^nibfin: GITHUB_\w+: /);
    assert.ok(!result.stderr.includes("secret-token"));
  });

  it("exits 1 on invalid input before it connects", async () => {
    const issues = fakeIssues(fakeIssue());
    const { deps, tokens } = depsFor(issues.github.client, { INPUT_ISSUE: "x" });
    const result = await capture(deps);
    assert.deepEqual(result, {
      code: 1,
      stdout: "",
      stderr: "nibfin: STAGE_INPUT_INVALID: INPUT_ISSUE must be a positive integer\n",
    });
    assert.deepEqual(tokens, []);
  });

  it("exits 1 on an unknown command", async () => {
    const issues = fakeIssues(fakeIssue());
    const { deps } = depsFor(issues.github.client, { INPUT_COMMAND: "deploy" });
    const result = await capture(deps);
    assert.equal(result.code, 1);
    assert.equal(
      result.stderr,
      "nibfin: STAGE_INPUT_INVALID: INPUT_COMMAND must be one of job-failed, " +
        "pull-image, repository-dispatch, run-ended, runner-request, wake\n",
    );
  });
});

describe("runAction run-ended", () => {
  const endedEnv = { INPUT_COMMAND: "run-ended", INPUT_RESULT: "cancelled" };

  it("reports a run that ended without a report and exits 0", async () => {
    const issues = fakeIssues(fakeIssue({ labels: ["scope"] }));
    fakeRunner(issues.github);
    issues.github.routes.set(
      "GET /repos/acme/runner/actions/runs/900/jobs",
      paged([], "jobs"),
    );
    const { deps, tokens } = depsFor(issues.github.client, endedEnv);
    const result = await capture(deps);
    assert.deepEqual(result, {
      code: 0,
      stdout: "GET /user\nAdded pending to acme/app#1\n",
      stderr: "",
    });
    assert.deepEqual(tokens, ["secret-token"]);
    const [comment] = issues.marked("pending");
    assert.equal(readPendingCause(comment.body).code, "JOB_FAILED");
    assert.equal(readPendingCause(comment.body).run, url);
    assert.ok(comment.body.includes("The `deliver` Job ended as `cancelled`"));
  });

  it("exits 1 on an invalid result before it connects", async () => {
    const issues = fakeIssues(fakeIssue());
    const { deps, tokens } = depsFor(issues.github.client, {
      ...endedEnv,
      INPUT_RESULT: "success",
    });
    const result = await capture(deps);
    assert.deepEqual(result, {
      code: 1,
      stdout: "",
      stderr:
        "nibfin: STAGE_INPUT_INVALID: INPUT_RESULT must be one of failure, cancelled\n",
    });
    assert.deepEqual(tokens, []);
  });
});

describe("runAction runner-request", () => {
  const requestEnv = {
    INPUT_COMMAND: "runner-request",
    "INPUT_JOB-TOKEN": "secret-job-token",
    GITHUB_EVENT_NAME: "issues",
    GITHUB_EVENT_PATH: "/runner/event.json",
    GITHUB_REPOSITORY: "acme/app",
  };
  const event = JSON.stringify({
    action: "opened",
    issue: {
      number: 1,
      title: "Nibfin runner request",
      body: "<!-- nibfin:runner-request -->\nssh-key-id: 5\n",
      user: { login: "ann", type: "User" },
    },
  });

  function requestWorld(token: string | null = "secret-token") {
    const issues = fakeIssues(fakeIssue({ labels: [] }));
    const { github } = issues;
    github.routes.set("GET /repos/acme/app/collaborators/ann/permission", {
      data: { permission: "write" },
    });
    github.routes.set("GET /users/ann/keys", paged([{ id: 5, key: "ssh-rsa AAAA" }]));
    github.routes.set("POST /repos/acme/app/actions/runners/registration-token", {
      status: 201,
      data: { token: "REG", expires_at: "2026-11-28T01:00:00Z" },
    });
    github.routes.set("PATCH /repos/acme/app/issues/1", (request) => {
      issues.main.state = (request.body as { state: "closed" }).state;
      return { data: { number: 1, state: issues.main.state } };
    });
    const overrides = { ...requestEnv, INPUT_TOKEN: token ?? undefined };
    return { issues, ...depsFor(github.client, overrides, event) };
  }

  it("answers the request with both tokens and exits 0", async () => {
    const world = requestWorld();
    const result = await capture(world.deps);
    assert.equal(result.code, 0);
    assert.equal(result.stderr, "");
    assert.ok(result.stdout.includes("::add-mask::REG\n"));
    assert.deepEqual(world.tokens, ["secret-job-token", "secret-token"]);
    const [answer] = world.issues.marked("runner-registration");
    assert.ok(answer.body.includes("\nCIPHER\n"));
  });

  it("answers as failed and exits 1 when the Nibfin token is missing", async () => {
    const world = requestWorld(null);
    const result = await capture(world.deps);
    assert.equal(result.code, 1);
    assert.equal(result.stderr, "nibfin: STAGE_INPUT_INVALID: INPUT_TOKEN is missing\n");
    assert.equal(world.issues.marked("runner-request-refused").length, 1);
    assert.equal(world.issues.main.state, "closed");
  });

  it("exits 1 on invalid input before it connects", async () => {
    const world = requestWorld();
    const env = { ...world.deps.env, "INPUT_JOB-TOKEN": undefined };
    const result = await capture({ ...world.deps, env });
    assert.deepEqual(result, {
      code: 1,
      stdout: "",
      stderr: "nibfin: STAGE_INPUT_INVALID: INPUT_JOB-TOKEN is missing\n",
    });
    assert.deepEqual(world.tokens, []);
  });
});

describe("runAction wake", () => {
  const wakeEnv = {
    INPUT_COMMAND: "wake",
    "INPUT_EXECUTION-REPO": "acme/runner",
    GITHUB_EVENT_NAME: "issues",
    GITHUB_EVENT_PATH: "/runner/event.json",
    GITHUB_REPOSITORY: "acme/app",
  };
  const opened = JSON.stringify({
    action: "opened",
    sender: { login: "ann" },
    issue: { number: 1, labels: [{ name: "scope" }] },
  });

  function wakeWorld(token: string | undefined = "secret-token", event = opened) {
    const issues = fakeIssues(fakeIssue());
    const { github } = issues;
    github.routes.set("GET /repos/acme/app/collaborators/ann/permission", {
      data: { permission: "write" },
    });
    const runner = fakeRunner(github);
    const overrides = { ...wakeEnv, INPUT_TOKEN: token };
    return { issues, runner, ...depsFor(github.client, overrides, event) };
  }

  it("dispatches the route run of the event's Issue and exits 0", async () => {
    const world = wakeWorld();
    const result = await capture(world.deps);
    assert.equal(result.code, 0);
    assert.equal(result.stderr, "");
    assert.ok(result.stdout.startsWith("GET /user\nDispatched Nibfin · acme/app#1 · "));
    assert.deepEqual(world.tokens, ["secret-token"]);
    assert.deepEqual(world.runner.dispatched, [
      { stage: "route", repo: "acme/app", issue: "1" },
    ]);
  });

  it("skips an event without a token and without connecting", async () => {
    const world = wakeWorld(undefined, JSON.stringify({}));
    const result = await capture({
      ...world.deps,
      env: { ...world.deps.env, GITHUB_EVENT_NAME: "pull_request_review" },
    });
    assert.deepEqual(result, {
      code: 0,
      stdout: "A review on a pull request that is not Nibfin's; not routed\n",
      stderr: "",
    });
    assert.deepEqual(world.tokens, []);
  });

  it("exits 1 when an event wakes an Issue but the token is missing", async () => {
    const world = wakeWorld("");
    const result = await capture(world.deps);
    assert.deepEqual(result, {
      code: 1,
      stdout: "",
      stderr: "nibfin: STAGE_INPUT_INVALID: INPUT_TOKEN is missing\n",
    });
  });

  it("exits 1 without pending when the execution repository is not set", async () => {
    const world = wakeWorld();
    const env = { ...world.deps.env, "INPUT_EXECUTION-REPO": "" };
    const result = await capture({ ...world.deps, env });
    assert.deepEqual(result, {
      code: 1,
      stdout: "",
      stderr:
        "nibfin: STAGE_INPUT_INVALID: The variable NIBFIN_EXECUTION_REPO is not set " +
        "(input execution-repo)\n",
    });
    assert.deepEqual(world.tokens, []);
    assert.deepEqual(world.issues.marked("pending"), []);
  });

  it("exits 1 with the failure after asking a person", async () => {
    const world = wakeWorld();
    world.issues.github.routes.set(`POST ${dispatchPath}`, failure(422));
    const result = await capture(world.deps);
    assert.equal(result.code, 1);
    assert.ok(result.stdout.endsWith("Added pending to acme/app#1\n"));
    assert.match(result.stderr, /^nibfin: GITHUB_WRITE_REJECTED: /);
    assert.ok(!result.stderr.includes("secret-token"));
  });
});

describe("runAction repository-dispatch", () => {
  const dispatchEnv = {
    INPUT_COMMAND: "repository-dispatch",
    INPUT_REPOSITORY: "acme/e2e",
    "INPUT_EVENT-TYPE": "issue-delivered",
    INPUT_PAYLOAD: '{"repository": "acme/app", "issue": 7}',
  };
  const path = "POST /repos/acme/e2e/dispatches";

  function dispatchWorld(route: Route = { status: 204 }) {
    const github = fakeGitHub({ [path]: route });
    return { github, ...depsFor(github.client, dispatchEnv) };
  }

  it("sends the event with its payload and exits 0", async () => {
    const world = dispatchWorld();
    const result = await capture(world.deps);
    assert.deepEqual(result, {
      code: 0,
      stdout: "GET /user\nSent issue-delivered to acme/e2e\n",
      stderr: "",
    });
    assert.deepEqual(world.tokens, ["secret-token"]);
    assert.deepEqual(
      world.github.writes().map((call) => call.body),
      [
        {
          event_type: "issue-delivered",
          client_payload: { repository: "acme/app", issue: 7 },
        },
      ],
    );
  });

  it("exits 1 with the failure after the retries, never the payload", async () => {
    const world = dispatchWorld(failure(422));
    const result = await capture(world.deps);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /^nibfin: GITHUB_WRITE_REJECTED: /);
    assert.equal(world.github.writes().length, 4);
    for (const text of [result.stdout, result.stderr]) {
      assert.ok(!text.includes("secret-token"));
      assert.ok(!text.includes("acme/app"));
    }
  });

  it("exits 1 on invalid input before it connects", async () => {
    const world = dispatchWorld();
    const env = { ...world.deps.env, INPUT_PAYLOAD: "[]" };
    const result = await capture({ ...world.deps, env });
    assert.deepEqual(result, {
      code: 1,
      stdout: "",
      stderr: "nibfin: STAGE_INPUT_INVALID: INPUT_PAYLOAD must be a JSON object\n",
    });
    assert.deepEqual(world.tokens, []);
  });
});

describe("defaultActionDeps", () => {
  it("reads the process environment", () => {
    assert.equal(defaultActionDeps.env, process.env);
  });

  it("reads a file as UTF-8 text", () => {
    const path = fileURLToPath(new URL("../../package.json", import.meta.url));
    const text = defaultActionDeps.readFile(path);
    assert.equal((JSON.parse(text) as { name: string }).name, "nibfin-core");
  });

  it("connects with Core's client, which reads the token's user", async () => {
    const fetches: string[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (input) => {
      fetches.push(input instanceof Request ? input.url : input.toString());
      return Promise.resolve(Response.json({ id: 9, login: "nibfin" }));
    };
    try {
      const client = await defaultActionDeps.connect("t", () => {});
      assert.deepEqual(client.actor, { id: 9, login: "nibfin" });
    } finally {
      globalThis.fetch = original;
    }
    assert.deepEqual(fetches, ["https://api.github.com/user"]);
  });

  it("connects the job token's client as github-actions[bot]", async () => {
    const fetches: string[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (input) => {
      fetches.push(input instanceof Request ? input.url : input.toString());
      return Promise.resolve(
        Response.json({ id: 41898282, login: "github-actions[bot]" }),
      );
    };
    try {
      const client = await defaultActionDeps.connectJob("t", () => {});
      assert.deepEqual(client.actor, { id: 41898282, login: "github-actions[bot]" });
    } finally {
      globalThis.fetch = original;
    }
    assert.deepEqual(fetches, ["https://api.github.com/users/github-actions%5Bbot%5D"]);
  });

  it("runs the real podman and waits for real", () => {
    assert.equal(defaultActionDeps.podman, realPodman);
    assert.equal(defaultActionDeps.wait, realWait);
  });

  it("runs age from PATH", async () => {
    const age = defaultActionDeps.age({ PATH: "/nibfin-no-such-directory" });
    await assert.rejects(age.check(), /^AgeError: age --version failed/);
  });
});

describe("runAction pull-image", () => {
  const image = `ghcr.io/taco3064/nibfin@sha256:${"c".repeat(64)}`;
  const pullEnv = { INPUT_COMMAND: "pull-image", INPUT_IMAGE: image };

  function pullDeps(statuses: number[], overrides: Record<string, string> = {}) {
    const calls: string[][] = [];
    const waits: number[] = [];
    const { deps } = depsFor(fakeIssues(fakeIssue()).github.client);
    deps.env = { ...pullEnv, ...overrides };
    deps.connect = () => Promise.reject(new Error("pull-image connects to no one"));
    deps.podman = ({ args, stderr }) => {
      calls.push([...args]);
      const exitCode = statuses.shift()!;
      if (exitCode !== 0) {
        stderr.write("Error: unexpected EOF\n");
      }
      return Promise.resolve({ exitCode, signal: null });
    };
    deps.wait = (seconds) => {
      waits.push(seconds);
      return Promise.resolve();
    };
    return { deps, calls, waits };
  }

  it("pulls the image, retrying a failed pull, and exits 0", async () => {
    const { deps, calls, waits } = pullDeps([125, 0]);
    const result = await capture(deps);
    assert.deepEqual(result, {
      code: 0,
      stdout:
        `podman pull ${image} (retry 1 of 3): exit code 125: Error: unexpected EOF; ` +
        `waiting 1 s\nPulled ${image}\n`,
      stderr: "Error: unexpected EOF\n",
    });
    assert.deepEqual(calls, [
      ["pull", image],
      ["pull", image],
    ]);
    assert.deepEqual(waits, [1]);
  });

  it("exits 1 with the code, the tries and the cause after the 3rd retry", async () => {
    const { deps, calls, waits } = pullDeps([125, 125, 125, 125]);
    const result = await capture(deps);
    assert.equal(result.code, 1);
    assert.ok(
      result.stderr.endsWith(
        `nibfin: STAGE_IMAGE_PULL_FAILED: podman pull ${image} failed after 4 tries ` +
          "(3 retries): exit code 125: Error: unexpected EOF\n",
      ),
    );
    assert.equal(calls.length, 4);
    assert.deepEqual(waits, [1, 4, 9]);
  });

  it("exits 1 on an invalid image before podman runs, without its value", async () => {
    const { deps, calls } = pullDeps([], { INPUT_IMAGE: "evil.example/x:1" });
    const result = await capture(deps);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /^nibfin: STAGE_INPUT_INVALID: INPUT_IMAGE must be /);
    assert.ok(!result.stderr.includes("evil.example"));
    assert.deepEqual(calls, []);
  });
});
