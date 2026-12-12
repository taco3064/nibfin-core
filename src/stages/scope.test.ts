import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import {
  type FakeRequest,
  failure,
  fakeToken,
  paged,
  rejection,
} from "../github/fake-github.test.ts";
import { operationOf } from "../github/fake-issue-record.test.ts";
import { GitHubError, guardIssue, IssueClosedError } from "../github/index.ts";
import type { JobContext } from "./context.ts";
import { PersonAskedError, StageError } from "./errors.ts";
import {
  agentResult,
  type AgentStep,
  answerCommentQuery,
  fakeDeps,
  fakeIssue,
  fakeUsage,
  type FakeIssue,
  fakeIssues,
  jobContext,
  makeCommittedWorkspace,
  seedComment,
} from "./fake-job.test.ts";
import { jobId } from "./fake-worker.test.ts";
import { readCause } from "./pending.ts";
import { publishRequestPlan } from "./scope-publish.ts";
import {
  defaultScopeDeps,
  type PublishOutcome,
  type PublishScope,
  type RequestPlan,
  runScopeStage,
  type ScopeDeps,
} from "./scope.ts";

let workspace: string;
before(async () => {
  workspace = await makeCommittedWorkspace("scope-");
});

const requestUrl = "https://github.com/acme/app/issues/1";
const marker = "<!-- nibfin:scope-request -->";
const ownUrl = "https://github.com/acme/lib/issues/7";
/** A stop line without facts, as Core writes it right after the marker. */
const plainStop = /^<!-- nibfin:stop at=\d{4}-\d\d-\d\dT[\d:.]+Z -->$/;
const lineTwo = (body: string) => body.split("\n")[1];
const causeOf = (body: string) => readCause({ key: "scope-request", body });

const page = <T>(nodes: T[]) => ({
  pageInfo: { hasNextPage: false, endCursor: null },
  nodes,
});
const list = <T>(nodes: T[]) => ({ totalCount: nodes.length, nodes });

interface World {
  visibility: Record<string, string>;
  /** Whether each `owner/repo:login` can be assigned; unlisted logins can. */
  unassignable: Set<string>;
  /** The request's own Issue on acme/lib, if any. */
  origin: "open" | "closed" | false;
}

/** acme/lib holds an open and a closed Issue and an open pull request; acme/app none. */
const lib = (repository: string) => repository === "acme/lib";

function openIssues(repository: string, world: World) {
  const nodes = lib(repository)
    ? [
        {
          number: 50,
          url: "https://github.com/acme/lib/issues/50",
          title: "Existing work in lib",
          body: "Existing body",
          labels: list([{ name: "scope" }]),
          assignees: list([{ login: "taco" }]),
          issueDependenciesSummary: { totalBlockedBy: 1 },
          blockedBy: {
            nodes: [{ url: "https://github.com/acme/lib/issues/49", state: "OPEN" }],
          },
        },
      ]
    : [];
  return { visibility: world.visibility[repository], issues: page(nodes) };
}

function closedIssues(repository: string) {
  const nodes = lib(repository)
    ? [
        {
          number: 48,
          url: "https://github.com/acme/lib/issues/48",
          title: "Old work",
          stateReason: "COMPLETED",
          labels: list([{ name: "delivered" }]),
        },
        {
          number: 47,
          url: "https://github.com/acme/lib/issues/47",
          title: "Older work",
          stateReason: null,
          labels: list([]),
        },
      ]
    : [];
  return { issues: page(nodes) };
}

function openPulls(repository: string) {
  const nodes = lib(repository)
    ? [
        {
          number: 51,
          url: "https://github.com/acme/lib/pull/51",
          title: "Fix lib",
          headRefName: "nibfin/issue-50",
        },
      ]
    : [];
  return { pullRequests: page(nodes) };
}

/** The scope stage's GraphQL reads; the comment query as the stage fakes answer it. */
function graphql(world: World, main: FakeIssue) {
  return (request: FakeRequest) => {
    const operation = operationOf(request.body);
    const { variables } = request.body as {
      variables: { owner: string; repo: string };
    };
    const repository = `${variables.owner}/${variables.repo}`;
    const answer = (data: unknown) => ({ data: { data } });
    switch (operation) {
      case "RequestOrigins":
        return answer({
          repository: {
            issue: {
              timelineItems: page(
                world.origin !== false
                  ? [
                      {
                        __typename: "CrossReferencedEvent",
                        source: {
                          __typename: "Issue",
                          number: 7,
                          url: ownUrl,
                          title: "Earlier part",
                          body: `Part.\nOrigin: ${requestUrl}`,
                          state: world.origin === "closed" ? "CLOSED" : "OPEN",
                          stateReason: world.origin === "closed" ? "COMPLETED" : null,
                          repository: { nameWithOwner: "acme/lib" },
                          labels: list([]),
                          assignees: list([]),
                        },
                      },
                    ]
                  : [],
              ),
            },
          },
        });
      case "RepositoryOpenIssues":
        return answer({ repository: openIssues(repository, world) });
      case "RepositoryClosedIssues":
        return answer({ repository: closedIssues(repository) });
      case "RepositoryOpenPulls":
        return answer({ repository: openPulls(repository) });
      default:
        return answerCommentQuery([main], request);
    }
  };
}

function setup(
  steps: AgentStep[],
  overrides: Partial<FakeIssue> = {},
  worldOverrides: Partial<World> = {},
) {
  const main = fakeIssue({ labels: ["request"], title: "Please add X", ...overrides });
  const issues = fakeIssues(main);
  const world: World = {
    visibility: { "acme/app": "PUBLIC", "acme/lib": "PRIVATE" },
    unassignable: new Set(),
    origin: false,
    ...worldOverrides,
  };
  const { github } = issues;
  github.routes.set("POST /graphql", graphql(world, main));
  github.routes.set("PATCH /repos/acme/app/issues/1", (request) => {
    const { state } = request.body as { state: "closed" };
    main.state = state;
    return { data: {} };
  });
  for (const repository of ["acme/app", "acme/lib"]) {
    github.routes.set(`GET /repos/${repository}/assignees/taco`, () =>
      world.unassignable.has(`${repository}:taco`)
        ? failure(404, "Not Found")
        : { status: 204 },
    );
  }
  const fake = fakeDeps(steps);
  const published: Array<{ scope: PublishScope; plan: RequestPlan }> = [];
  /** What the stubbed publication does; it records its call and stops by default. */
  const outcomes: Array<(scope: PublishScope) => Promise<PublishOutcome>> = [];
  const deps: ScopeDeps = {
    ...fake.deps,
    publish: (scope, plan) => {
      published.push({ scope, plan });
      const next = outcomes.shift();
      return next === undefined ? Promise.resolve({ kind: "stopped" }) : next(scope);
    },
  };
  const context: JobContext = jobContext(workspace);
  const run = () => runScopeStage(context, github.client, deps);
  return { issues, main, world, context, fake, deps, published, outcomes, run };
}

const roleOf = (prompt: string) => /Your role is ([^.]+)\./.exec(prompt)?.[1];

const feasible = agentResult({
  outcome: "feasible",
  reason: "Feasible in acme/lib's parser.",
  repositories: ["acme/lib"],
});
const newIssue = {
  key: "parser",
  repository: "acme/lib",
  title: "Add the X parser",
  body: `Parse X.\n\nOrigin: ${requestUrl}`,
  blockedBy: [],
};
const planReady = (deduplication = "verified") =>
  agentResult({
    outcome: "PLAN_READY",
    deduplication,
    report: "## Plan\nOne Issue.",
    issues: [newIssue],
  });

describe("runScopeStage eligibility", () => {
  for (const [name, overrides, expected] of [
    ["scope", { labels: ["request", "scope"] }, "shape"],
    ["pending", { labels: ["request", "pending"] }, "ineligible (pending)"],
    ["paused", { labels: ["request", "pause"] }, "ineligible (paused)"],
    ["closed", { state: "closed" }, "ineligible (closed)"],
    ["unassigned", { assignees: [] }, "ineligible (no-assignee)"],
  ] as Array<[string, Partial<FakeIssue>, string]>) {
    it(`runs nothing for a ${name} request`, async () => {
      const t = setup([], overrides);
      assert.equal(await t.run(), 0);
      assert.deepEqual(t.fake.logs, [
        `acme/app#1 is not at the scope stage: ${expected}`,
      ]);
      assert.deepEqual(t.fake.runs, []);
      assert.deepEqual(t.fake.configReads, []);
      assert.deepEqual(t.issues.github.writes(), []);
    });
  }

  it("uses the default publication when no deps are given", () => {
    assert.equal(defaultScopeDeps.publish, publishRequestPlan);
  });
});

describe("runScopeStage Investigation", () => {
  it("closes an already covered request as not planned with one comment", async () => {
    const covering = "https://github.com/acme/app/issues/9";
    const t = setup([
      agentResult({
        outcome: "already-covered",
        reason: "main already parses X.",
        covering,
      }),
    ]);
    assert.equal(await t.run(), 0);
    const [comment] = t.issues.marked("scope-request");
    assert.equal(t.issues.marked("scope-request").length, 1);
    assert.match(comment.body, /already covered, so it is closed as not planned/);
    assert.match(comment.body, new RegExp(`Covering Issue: ${covering}`));
    assert.match(comment.body, /main already parses X\./);
    // The Investigation that judged it is counted.
    const total = /\n### Token usage\n[\s\S]*\n\| \*\*Total\*\* \| 1 \| 10 \|/;
    assert.match(comment.body, total);
    assert.doesNotMatch(comment.body, /nibfin:stop/);
    assert.equal(t.main.state, "closed");
    assert.ok(!t.main.labels.includes("pending"));
    const close = t.issues.github.writes().find((call) => call.method === "PATCH");
    assert.deepEqual(close?.body, { state: "closed", state_reason: "not_planned" });
    assert.equal(t.fake.runs.length, 1);
    const [run] = t.fake.runs;
    assert.equal(roleOf(run.prompt), "Investigation");
    assert.match(run.prompt, /^SKILL TEXT OF shape/);
    assert.match(
      run.prompt,
      /## Visibility\n\n- acme\/app \(the request repository\): public/,
    );
    assert.match(run.prompt, /## Inventory of acme\/app \(public\)/);
    assert.match(run.prompt, /Title: Please add X/);
    assert.doesNotMatch(run.prompt, /ghs_fake/);
    assert.deepEqual(t.fake.skillReads, ["shape", "scope"]);
  });

  it("stops before the close when paused after the comment", async () => {
    const covered = agentResult({
      outcome: "already-covered",
      reason: "Done in main.",
      covering: null,
    });
    const t = setup([covered]);
    const route = "POST /repos/acme/app/issues/1/comments";
    const post = t.issues.github.routes.get(route) as (r: FakeRequest) => unknown;
    t.issues.github.routes.set(route, (request) => {
      const { body } = request.body as { body: string };
      if (body.includes("nibfin:scope-request")) {
        t.main.labels.push("pause");
      }
      return post(request) as never;
    });
    assert.equal(await t.run(), 0);
    const [comment] = t.issues.marked("scope-request");
    assert.doesNotMatch(comment.body, /Covering Issue/);
    assert.equal(t.main.state, "open");
    assert.equal(
      t.fake.logs.at(-1),
      "acme/app#1 is not at the scope stage: ineligible (paused)",
    );
  });

  for (const [outcome, verdict, state, listed] of [
    ["not-feasible", "Not feasible", "closed", "closed, completed"],
    ["needs-person", "Needs a person", "open", "open"],
  ] as const) {
    it(`adds pending with one comment when ${outcome}`, async () => {
      const t = setup(
        [agentResult({ outcome, reason: "R3.9 needs an Owner call." })],
        {},
        {
          origin: state,
        },
      );
      assert.equal(await t.run(), 0);
      const [comment] = t.issues.marked("scope-request");
      assert.match(comment.body, /Only a person can decide/);
      assert.match(comment.body, new RegExp(`Judgment: ${verdict}`));
      assert.match(comment.body, /R3\.9 needs an Owner call\./);
      assert.ok(comment.body.includes(`- ${ownUrl} (${listed})`));
      assert.match(comment.body, /remove `pending`; the Scope stage then starts again/);
      assert.match(lineTwo(comment.body), plainStop);
      assert.equal(causeOf(comment.body).code, undefined);
      assert.ok(t.main.labels.includes("pending"));
      assert.equal(t.main.state, "open");
      assert.equal(t.fake.runs.length, 1);
      assert.match(
        t.fake.runs[0].prompt,
        /## The request's own Issues\n\n### https:\/\/github.com\/acme\/lib\/issues\/7/,
      );
    });
  }

  it("updates the same comment on a redo", async () => {
    const t = setup([agentResult({ outcome: "not-feasible", reason: "New reason" })]);
    const seeded = seedComment(t.issues, t.main, `${marker}\nOld reason`);
    assert.equal(await t.run(), 0);
    const comments = t.issues.marked("scope-request");
    assert.equal(comments.length, 1);
    assert.equal(comments[0].id, seeded.id);
    assert.match(lineTwo(comments[0].body), plainStop);
    assert.match(comments[0].body, /New reason/);
    assert.match(comments[0].body, /None yet\./);
  });

  it("stops without writing when pause or pending is added during the run", async () => {
    for (const label of ["pause", "pending"]) {
      const t = setup([]);
      t.fake.deps.runAgent = async (options) => {
        await options.beforeStart?.();
        t.main.labels.push(label);
        const value = { outcome: "not-feasible", reason: "x" };
        const finalMessage = agentResult(value);
        const output = { finalMessage, structured: value, session: "s" };
        return { exitCode: 0, ...output, usage: fakeUsage };
      };
      const deps = { ...t.deps, runAgent: t.fake.deps.runAgent };
      assert.equal(
        await runScopeStage(jobContext(workspace), t.issues.github.client, deps),
        0,
      );
      assert.deepEqual(t.issues.github.writes(), []);
    }
  });

  it("investigates again after the request is edited during the run", async () => {
    const t = setup([
      () => {
        t.main.body = "Now asks for Y.";
        return agentResult({ outcome: "not-feasible", reason: "X is impossible" });
      },
      agentResult({ outcome: "needs-person", reason: "Y needs a decision" }),
    ]);
    assert.equal(await t.run(), 0);
    assert.equal(t.fake.runs.length, 2);
    assert.ok(t.fake.runs.every((run) => roleOf(run.prompt) === "Investigation"));
    assert.match(t.fake.runs[1].prompt, /Now asks for Y\./);
    assert.ok(t.fake.logs.includes("Round 1: the request changed; investigating again"));
    assert.match(t.issues.marked("scope-request")[0].body, /Y needs a decision/);
  });

  it("fails an invalid result before any write", async () => {
    const invalid = agentResult({ outcome: "feasible", reason: "x" });
    const t = setup([invalid, invalid]);
    const error = await rejection(t.run());
    assert.ok(error instanceof StageError);
    assert.equal(error.code, "STAGE_RESULT_INVALID");
    assert.deepEqual(t.issues.github.writes(), []);
  });
});

describe("runScopeStage Plan", () => {
  it("hands a verified PLAN_READY plan to publication without writing", async () => {
    const t = setup([feasible, planReady()], { body: "" }, { origin: "open" });
    t.world.unassignable.add("acme/lib:taco");
    assert.equal(await t.run(), 0);
    assert.deepEqual(t.issues.github.writes(), []);
    assert.equal(t.published.length, 1);
    const [{ scope, plan }] = t.published;
    assert.deepEqual(scope.issue, { owner: "acme", repo: "app", number: 1 });
    assert.ok(!scope.redact(`token ${fakeToken}`).includes(fakeToken));
    assert.deepEqual(plan, {
      request: requestUrl,
      investigation: "Feasible in acme/lib's parser.",
      report: "## Plan\nOne Issue.",
      issues: [newIssue],
      rootCause: null,
    });
    const [, planRun] = t.fake.runs;
    assert.equal(roleOf(planRun.prompt), "Plan");
    assert.match(planRun.prompt, /^SKILL TEXT OF scope/);
    const lines = [
      "## Visibility\n\n- acme/app (the request repository): public\n- acme/lib: private",
      "## Inventory of acme/lib (private)",
      "Existing work in lib",
      "Blocked by: https://github.com/acme/lib/issues/49 (open)",
      "- https://github.com/acme/lib/issues/48 (closed (completed)): Old work " +
        "[labels: delivered]",
      "- https://github.com/acme/lib/issues/47 (closed): Older work [labels: none]",
      "- https://github.com/acme/lib/pull/51 (head nibfin/issue-50): Fix lib",
      "## Inventory of acme/app (public)\n\nVisibility: public\n\n" +
        "### Open Issues\n\nNone.",
      "Title: Please add X\nAssignees: taco\n\n(no description)",
      "State: open\nTitle: Earlier part",
    ];
    for (const line of lines) {
      assert.ok(planRun.prompt.includes(line), line);
    }
    assert.match(
      planRun.prompt,
      /## Investigation judgment: feasible\n\nFeasible in acme\/lib's parser\./,
    );
    assert.match(
      planRun.prompt,
      /- taco in acme\/app: assignable\n- taco in acme\/lib: not assignable/,
    );
    const assigneeCalls = t.issues.github.calls.filter((call) =>
      call.path.includes("/assignees/"),
    );
    assert.equal(assigneeCalls.length, 2);
    assert.deepEqual(t.issues.github.waits, []);
  });

  for (const [name, message, verdict] of [
    [
      "PLAN_BLOCKED",
      agentResult({ outcome: "PLAN_BLOCKED", reason: "Gap" }),
      "PLAN_BLOCKED",
    ],
    [
      "AUTHORITY_UPDATE_REQUIRED",
      agentResult({ outcome: "AUTHORITY_UPDATE_REQUIRED", reason: "Gap" }),
      "AUTHORITY_UPDATE_REQUIRED",
    ],
    [
      "unverified deduplication",
      planReady("unverified"),
      "PLAN_READY without verified deduplication",
    ],
  ]) {
    it(`adds pending for ${name}`, async () => {
      const t = setup([feasible, message]);
      assert.equal(await t.run(), 0);
      assert.equal(t.published.length, 0);
      assert.ok(t.main.labels.includes("pending"));
      const [comment] = t.issues.marked("scope-request");
      assert.ok(comment.body.includes(`Judgment: ${verdict}`));
    });
  }

  it("rejects a plan for a repository the stage did not read", async () => {
    const plan = agentResult({
      outcome: "PLAN_READY",
      deduplication: "verified",
      report: "r",
      issues: [{ ...newIssue, repository: "acme/other" }],
    });
    const t = setup([feasible, plan, plan]);
    const error = await rejection(t.run());
    assert.ok(error instanceof StageError);
    assert.equal(error.code, "STAGE_RESULT_INVALID");
    assert.equal(t.published.length, 0);
  });

  it("stops before publishing when pending is added during the Plan", async () => {
    const t = setup([
      feasible,
      () => {
        t.main.labels.push("pending");
        return planReady();
      },
    ]);
    assert.equal(await t.run(), 0);
    assert.equal(t.published.length, 0);
    assert.deepEqual(t.issues.github.writes(), []);
  });

  it("fails the run when pending is not read back", async () => {
    const t = setup([feasible, agentResult({ outcome: "PLAN_BLOCKED", reason: "Gap" })]);
    t.issues.github.routes.set("POST /repos/acme/app/issues/1/labels", { data: [] });
    const error = await rejection(t.run());
    assert.ok(error instanceof GitHubError);
    assert.equal(error.code, "GITHUB_WRITE_UNCONFIRMED");
  });
});

describe("runScopeStage publication", () => {
  const runUrl = `job ${jobId}`;
  const createdUrl = "https://github.com/acme/lib/issues/60";
  const published = [{ key: "parser", url: createdUrl }];
  const unconfirmed = new GitHubError(
    "GITHUB_WRITE_UNCONFIRMED",
    "add scope to " + createdUrl,
    new Error("The read-back labels lack scope"),
  );

  it("hands publication the request, its Assignees and a re-check", async () => {
    const t = setup([feasible, planReady()]);
    const checks: string[] = [];
    t.outcomes.push(async (scope) => {
      checks.push(await scope.recheck());
      t.main.labels.push("pause");
      checks.push(await scope.recheck());
      return { kind: "stopped" };
    });
    assert.equal(await t.run(), 0);
    const [{ scope }] = t.published;
    assert.deepEqual(scope.issue, { owner: "acme", repo: "app", number: 1 });
    assert.deepEqual(scope.assignees, ["taco"]);
    assert.deepEqual(checks, ["scope", "stopped"]);
    assert.deepEqual(t.issues.github.writes(), []);
  });

  it("gives publication the registered repositories", async () => {
    const worker = setup([feasible, planReady()]);
    worker.issues.github.routes.set(
      "GET /installation/repositories",
      paged([{ full_name: "Acme/Core" }], "repositories"),
    );
    assert.equal(await worker.run(), 0);
    const [{ scope }] = worker.published;
    assert.deepEqual(await scope.registeredRepositories(), ["acme/core"]);
  });

  it("ends without further writes when published", async () => {
    const t = setup([feasible, planReady()]);
    t.outcomes.push(() => Promise.resolve({ kind: "published", published }));
    assert.equal(await t.run(), 0);
    assert.deepEqual(t.issues.github.writes(), []);
    assert.deepEqual(t.issues.marked("pending"), []);
  });

  it("investigates again when the request is edited during publication", async () => {
    const t = setup([
      feasible,
      planReady(),
      agentResult({ outcome: "needs-person", reason: "Y needs a decision" }),
    ]);
    t.outcomes.push(async (scope) => {
      t.main.body = "Now asks for Y.";
      return { kind: await scope.recheck() } as PublishOutcome;
    });
    assert.equal(await t.run(), 0);
    assert.equal(t.fake.runs.length, 3);
    assert.equal(roleOf(t.fake.runs[2].prompt), "Investigation");
    assert.match(t.fake.runs[2].prompt, /Now asks for Y\./);
    assert.ok(t.fake.logs.includes("Round 1: the request changed; investigating again"));
    assert.match(t.issues.marked("scope-request")[0].body, /Y needs a decision/);
  });

  it("adds pending with the verdict and the Issues for a replan", async () => {
    const t = setup([feasible, planReady()], {}, { origin: "open" });
    t.outcomes.push(() =>
      Promise.resolve({
        kind: "person",
        verdict: "REPLAN_REQUIRED",
        reason: "An Issue is not in the plan.",
        published,
      }),
    );
    assert.equal(await t.run(), 0);
    const [comment] = t.issues.marked("scope-request");
    assert.ok(comment.body.includes("Judgment: REPLAN_REQUIRED"));
    assert.ok(comment.body.includes("An Issue is not in the plan."));
    assert.ok(comment.body.includes("Issues published so far:\n- parser: " + createdUrl));
    assert.ok(comment.body.includes("- " + ownUrl + " (open)"));
    assert.doesNotMatch(comment.body, /Code:/);
    assert.match(lineTwo(comment.body), plainStop);
    assert.ok(t.main.labels.includes("pending"));
    assert.deepEqual(t.issues.marked("pending"), []);
  });

  /** The run ends with the failure a person was already asked about. */
  async function assertAsked(run: Promise<number>) {
    const error = await rejection(run);
    assert.ok(error instanceof PersonAskedError);
    assert.equal(error.original, unconfirmed);
  }

  it("logs the failure, comments once, adds pending and ends with it", async () => {
    const t = setup([feasible, planReady()]);
    t.outcomes.push(() =>
      Promise.resolve({
        kind: "person",
        verdict: "PARTIAL_PUBLICATION",
        reason: unconfirmed.message,
        published,
        error: unconfirmed,
      }),
    );
    await assertAsked(t.run());
    assert.ok(
      t.fake.logs.includes("nibfin: GITHUB_WRITE_UNCONFIRMED: " + unconfirmed.message),
    );
    const comments = t.issues.marked("scope-request");
    assert.equal(comments.length, 1);
    const { body } = comments[0];
    assert.ok(body.includes("Judgment: PARTIAL_PUBLICATION"));
    assert.ok(body.includes("Issues published so far:\n- parser: " + createdUrl));
    assert.ok(body.includes("- Code: `GITHUB_WRITE_UNCONFIRMED`"));
    assert.ok(body.includes("- Run: " + runUrl));
    assert.ok(body.includes("```text\n" + unconfirmed.message + "\n```"));
    assert.match(body, /This looks temporary .*removing the label retries it/s);
    assert.deepEqual(causeOf(body), {
      code: "GITHUB_WRITE_UNCONFIRMED",
      run: runUrl,
      temporary: true,
      reset: undefined,
      fromRepair: false,
    });
    assert.ok(t.main.labels.includes("pending"));
    assert.deepEqual(t.issues.marked("pending"), []);
  });

  it("writes a rejected failure comment again without the message", async () => {
    const t = setup([feasible, planReady()]);
    t.outcomes.push(() =>
      Promise.resolve({
        kind: "person",
        verdict: "PUBLICATION_BLOCKED",
        reason: "r",
        published: [],
        error: unconfirmed,
      }),
    );
    const route = "POST /repos/acme/app/issues/1/comments";
    const post = t.issues.github.routes.get(route) as (r: FakeRequest) => unknown;
    t.issues.github.routes.set(route, (request) =>
      (request.body as { body: string }).body.includes("```text")
        ? failure(422, "Body is too long")
        : (post(request) as never),
    );
    await assertAsked(t.run());
    const [comment] = t.issues.marked("scope-request");
    assert.ok(comment.body.includes("The full message is in the run log."));
    assert.ok(comment.body.includes("Issues published so far:\nNone."));
    assert.equal(causeOf(comment.body).code, "GITHUB_WRITE_UNCONFIRMED");
    assert.ok(t.main.labels.includes("pending"));
  });

  it("throws the original failure when its comment cannot be written", async () => {
    const t = setup([feasible, planReady()]);
    t.outcomes.push(() =>
      Promise.resolve({
        kind: "person",
        verdict: "PARTIAL_PUBLICATION",
        reason: "r",
        published,
        error: unconfirmed,
      }),
    );
    t.issues.github.routes.set("POST /repos/acme/app/issues/1/comments", failure(500));
    const error = await rejection(t.run());
    assert.equal(error, unconfirmed);
    assert.ok(
      t.fake.logs.some((line) => line.startsWith("nibfin: could not ask a person: ")),
    );
    assert.ok(!t.main.labels.includes("pending"));
  });
});

describe("runScopeStage failed runs the request names", () => {
  const section = "## Failed runs the request names";
  const notFeasible = agentResult({ outcome: "not-feasible", reason: "No." });
  const job = (id: number, name: string, conclusion: string | null, url = true) => ({
    id,
    name,
    status: conclusion === null ? "in_progress" : "completed",
    conclusion,
    html_url: url ? `https://github.com/acme/app/actions/runs/77/job/${id}` : null,
  });

  it("gives both roles each failed job's redacted log tail", async () => {
    const t = setup([feasible, planReady()], {
      title: "CI broke in https://github.com/ACME/app/actions/runs/77/attempts/2",
      body:
        "See [the run](https://github.com/acme/app/actions/runs/77/job/5?pr=1) " +
        "and https://github.com/acme/app/actions/runs/77 again.",
    });
    const { routes } = t.issues.github;
    routes.set(
      "GET /repos/ACME/app/actions/runs/77/jobs",
      paged(
        [
          job(5, "verify", "failure"),
          job(6, "build", "success"),
          job(8, "lint", "timed_out", false),
          job(9, "deploy", null),
        ],
        "jobs",
      ),
    );
    const log = Array.from({ length: 250 }, (_, line) => `line ${line + 1}`);
    log[248] = `token ${fakeToken} leaked`;
    routes.set("GET /repos/ACME/app/actions/jobs/5/logs", {
      data: `${log.join("\n")}\n`,
    });
    assert.equal(await t.run(), 0);
    assert.equal(t.fake.runs.length, 2);
    const jobsCalls = t.issues.github.calls.filter((call) => call.path.endsWith("/jobs"));
    assert.equal(jobsCalls.length, 1);
    assert.equal(jobsCalls[0].query.get("filter"), "latest");
    for (const { prompt } of t.fake.runs) {
      assert.ok(!prompt.includes(fakeToken));
      const start = prompt.indexOf(section);
      assert.ok(start > prompt.indexOf("## The request's own Issues"));
      assert.ok(start < prompt.indexOf("## Inventory of acme/app"));
      assert.match(prompt, /internal logs of a private repository/);
      const expected = [
        "### https://github.com/ACME/app/actions/runs/77\n\nRepository: ACME/app",
        "Jobs of the latest attempt:\n\n" +
          "- verify (failed): https://github.com/acme/app/actions/runs/77/job/5\n" +
          "- build (success): https://github.com/acme/app/actions/runs/77/job/6\n" +
          "- lint (failed): (no URL)\n" +
          "- deploy (pending): https://github.com/acme/app/actions/runs/77/job/9",
        "#### Job verify\n\nLast 200 lines of the job log:\n\n```text\nline 51\n",
        "token *** leaked\nline 250\n```",
        "#### Job lint\n\nThe job log is not available.",
      ];
      for (const part of expected) {
        assert.ok(prompt.includes(part), part);
      }
      assert.ok(!prompt.includes("line 50\n"));
      assert.ok(!prompt.includes("#### Job build"));
      assert.equal(prompt.split("/actions/runs/77\n").length, 2);
    }
  });

  it("names unreadable runs and logs with GitHub's answer and still judges", async () => {
    const t = setup([notFeasible], {
      body: [
        "https://github.com/acme/secret/actions/runs/3",
        "https://github.com/acme/app/actions/runs/40",
        "https://github.com/acme/app/actions/runs/41",
        "https://github.com/acme/app/actions/runs/42",
      ].join("\n"),
    });
    const { routes } = t.issues.github;
    routes.set(
      "GET /repos/acme/app/actions/runs/40/jobs",
      paged([job(12, "verify", "failure")], "jobs"),
    );
    routes.set("GET /repos/acme/app/actions/jobs/12/logs", { status: 410, data: {} });
    routes.set(
      "GET /repos/acme/app/actions/runs/41/jobs",
      paged([job(13, "verify", "success")], "jobs"),
    );
    routes.set("GET /repos/acme/app/actions/runs/42/jobs", paged([], "jobs"));
    assert.equal(await t.run(), 0);
    const [{ prompt }] = t.fake.runs;
    const expected = [
      "### https://github.com/acme/secret/actions/runs/3\n\nRepository: acme/secret\n\n" +
        "Unreadable: read jobs of acme/secret run 3: read failed (HTTP 404: Not Found)",
      "#### Job verify\n\nThe job log is unreadable: " +
        "read log of acme/app job 12: read failed (HTTP 410)\n\n###",
      "- verify (success): https://github.com/acme/app/actions/runs/77/job/13\n\n" +
        "No failed job in the latest attempt.",
      "Jobs of the latest attempt:\n\nNone.\n\nNo failed job in the latest attempt.",
    ];
    for (const part of expected) {
      assert.ok(prompt.includes(part), part);
    }
    assert.match(t.issues.marked("scope-request")[0].body, /Judgment: Not feasible/);
  });

  it("reads at most ten runs and lists the rest as not read", async () => {
    const urls = Array.from(
      { length: 12 },
      (_, index) => `https://github.com/acme/app/actions/runs/${index + 1}`,
    );
    const t = setup([notFeasible], { body: [...urls, urls[0]].join(" ") });
    for (let id = 1; id <= 12; id++) {
      t.issues.github.routes.set(
        `GET /repos/acme/app/actions/runs/${id}/jobs`,
        paged([], "jobs"),
      );
    }
    assert.equal(await t.run(), 0);
    const runReads = t.issues.github.calls.filter((call) => call.path.endsWith("/jobs"));
    assert.equal(runReads.length, 10);
    const [{ prompt }] = t.fake.runs;
    for (const id of [11, 12]) {
      assert.ok(
        prompt.includes(
          `### https://github.com/acme/app/actions/runs/${id}\n\n` +
            "Repository: acme/app\n\nNot read: the request names more than 10 runs; " +
            "Core reads the first 10",
        ),
        String(id),
      );
    }
    const headings = prompt.split("### https://github.com/acme/app/actions/runs/");
    assert.equal(headings.length, 13);
  });

  it("gives a request without run URLs no runs section and reads no run", async () => {
    const t = setup([notFeasible], {
      body: "See https://github.com/acme/app/actions and /actions/runs/5.",
    });
    assert.equal(await t.run(), 0);
    assert.ok(!t.fake.runs[0].prompt.includes(section));
    assert.ok(!t.issues.github.calls.some((call) => call.path.includes("/actions/")));
  });

  for (const [name, route, answer] of [
    ["a server error", "GET /repos/acme/app/actions/runs/7/jobs", failure(502)],
    [
      "a rate limit",
      "GET /repos/acme/app/actions/jobs/14/logs",
      {
        status: 403,
        data: { message: "API rate limit exceeded" },
        headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "0" },
      },
    ],
  ] as const) {
    it(`fails the stage on ${name} after the retries, before any agent`, async () => {
      const t = setup([], { body: "https://github.com/acme/app/actions/runs/7" });
      t.issues.github.routes.set(
        "GET /repos/acme/app/actions/runs/7/jobs",
        paged([job(14, "verify", "failure")], "jobs"),
      );
      t.issues.github.routes.set(route, answer);
      const error = await rejection(t.run());
      assert.ok(error instanceof GitHubError);
      assert.equal(error.code, "GITHUB_READ_FAILED");
      const tries = t.issues.github.calls.filter((call) => `GET ${call.path}` === route);
      assert.equal(tries.length, 4);
      assert.deepEqual(t.fake.runs, []);
      assert.deepEqual(t.issues.github.writes(), []);
    });
  }
});

describe("runScopeStage with the scripted provider", () => {
  const scripted = (t: ReturnType<typeof setup>) =>
    runScopeStage(
      jobContext(workspace, undefined, "scripted"),
      t.issues.github.client,
      t.deps,
    );

  it("plans one new Issue in the request repository without a script", async () => {
    const block = '```nibfin-script\n{"shape-author": {}}\n```';
    const t = setup([], { body: `Make X.\n\n${block}` });
    assert.equal(await scripted(t), 0);
    assert.deepEqual(t.fake.runs, []);
    assert.equal(t.published.length, 1);
    assert.deepEqual(t.published[0].plan, {
      request: requestUrl,
      investigation: "The scripted run treats the request as feasible.",
      report: "The scripted run planned the Issues below.",
      issues: [
        {
          key: "issue-1",
          repository: "acme/app",
          title: "Please add X",
          // The script block goes along, so it can drive the new Issue too.
          body: `Make X.\n\n${block}\n\nOrigin: ${requestUrl}`,
          blockedBy: [],
        },
      ],
      rootCause: null,
    });
  });

  it("keeps an Origin line the request body already has", async () => {
    const t = setup([], { body: `Origin: ${requestUrl}\n` });
    assert.equal(await scripted(t), 0);
    const [issue] = t.published[0].plan.issues;
    assert.ok("body" in issue);
    assert.equal(issue.body, `Origin: ${requestUrl}`);
    const u = setup([], { body: null });
    assert.equal(await scripted(u), 0);
    const [empty] = u.published[0].plan.issues;
    assert.ok("body" in empty);
    assert.equal(empty.body, `Origin: ${requestUrl}`);
  });

  it("reuses the request's own Issues", async () => {
    const t = setup([], { body: "" }, { origin: "open" });
    assert.equal(await scripted(t), 0);
    assert.deepEqual(t.published[0].plan.issues, [
      { key: "issue-1", reuse: ownUrl, blockedBy: [] },
    ]);
  });

  it("follows a scripted Investigation result", async () => {
    const result = { outcome: "needs-person", reason: "Decide the X format." };
    const block = JSON.stringify({ "scope-investigation": { result } });
    const t = setup([], { body: `\`\`\`nibfin-script\n${block}\n\`\`\`` });
    assert.equal(await scripted(t), 0);
    assert.deepEqual(t.published, []);
    assert.ok(t.issues.main.labels.includes("pending"));
    assert.match(t.issues.marked("scope-request")[0].body, /Decide the X format\./);
  });
});

describe("runScopeStage with a guarded request", () => {
  const request = { owner: "acme", repo: "app", number: 1 };
  async function guarded(t: ReturnType<typeof setup>) {
    const { client } = t.issues.github;
    const guard = await guardIssue(client, request, { ownIssueOnly: true });
    return runScopeStage(t.context, guard, t.deps);
  }

  it("ends ISSUE_CLOSED for a request closed during the investigation", async () => {
    const t = setup([
      () => {
        t.main.state = "closed";
        return feasible;
      },
    ]);
    const error = await rejection(guarded(t));
    assert.ok(error instanceof IssueClosedError);
    assert.deepEqual(t.issues.github.writes(), []);
  });

  const unconfirmed = new GitHubError("GITHUB_WRITE_UNCONFIRMED", "unsure", new Error());

  it("keeps the failed write of a publication whose request was closed", async () => {
    const t = setup([feasible, planReady()]);
    t.outcomes.push(() => {
      t.main.state = "closed";
      return Promise.resolve({
        kind: "person",
        verdict: "PARTIAL_PUBLICATION",
        reason: "r",
        published: [],
        error: unconfirmed,
      });
    });
    const error = await rejection(guarded(t));
    assert.ok(error instanceof IssueClosedError);
    assert.equal(error.cause, unconfirmed);
    assert.deepEqual(t.issues.marked("scope-request"), []);
  });
});
