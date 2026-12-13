// `publish_plan` and `publish_apply` against a GitHub that keeps what they write.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import "./fake-cloudflare.test.ts";
import {
  ann,
  type FakeIssue,
  FakePublishGitHub,
  token,
  toolContext,
} from "./fake-publish.test.ts";
import { manualSections, requiredSections } from "../github/publish-steps.ts";
import type { Edge, PlannedIssue } from "./publish-manifest.ts";

const { publishApply, publishPlan } = await import("./mcp-publish.ts");
const { badArgument, tools } = await import("./mcp-tools.ts");

let logMock: ReturnType<typeof mock.method>;
beforeEach(() => {
  logMock = mock.method(console, "log", () => {});
});
afterEach(() => logMock.mock.restore());

const headings = requiredSections.map((name) => `## ${name}\n\ntext`).join("\n\n");
const sections = `${headings}\n\nProposal rules: none`;

const planned = (
  key: string,
  repository = "acme/app",
  fields: Partial<PlannedIssue> = {},
): PlannedIssue => ({
  key, repository, title: `Do ${key}`, body: sections, assignees: ["ann"], ...fields,
});

const edge = (blocked: string, blockedBy: string): Edge =>
  ({ blocked, blocked_by: blockedBy });

const manifestOf = (issues: unknown, edges: unknown = [], more: object = {}) =>
  ({ plan: "p-1", conclusion: "PLAN_READY: all covered", issues, edges, ...more });

const two = manifestOf(
  [
    planned("web", "acme/web", { body: `${sections}\nAfter {{api}}.` }),
    planned("api"),
  ],
  [edge("web", "api")],
);

interface Answer {
  state: string;
  reasons?: Array<{ code: string; message: string }>;
  hash?: string;
  left?: string[];
  issues?: Array<{ key: string; url: string }>;
  writes?: Array<Record<string, unknown>>;
  operation?: string;
  reason?: string;
  closed?: string[];
  checked?: string[];
}

const plan = async (github: FakePublishGitHub, manifest: object, used = 0) =>
  await publishPlan(toolContext(github, used), token, { manifest }) as Answer;

const apply = async (
  github: FakePublishGitHub,
  manifest: object,
  hash: string,
  used = 0,
) => await publishApply(
  toolContext(github, used), token, { manifest, hash }) as Answer;

/** A preview, then one apply with its hash. */
async function published(
  github: FakePublishGitHub,
  manifest: object,
  used = 0,
): Promise<Answer & { hash: string }> {
  const { hash } = await plan(github, manifest);
  return { ...await apply(github, manifest, hash!, used), hash: hash! };
}

const codes = ({ reasons = [] }: Answer) =>
  [...new Set(reasons.map((reason) => reason.code))].sort();

const state = (github: FakePublishGitHub) => github.issues.map(
  ({ repo, title, labels, assignees, blockedBy }) =>
    ({ repo, title, labels, assignees, blockedBy }));

const done = [
  { repo: "acme/app", title: "Do api", labels: ["scope"], assignees: ["ann"],
    blockedBy: [] },
  { repo: "acme/web", title: "Do web", labels: ["scope"], assignees: ["ann"],
    blockedBy: [1001] },
];

/** The Issue of `key` as an earlier run left it. */
const earlier = (
  github: FakePublishGitHub,
  key: string,
  fields: Partial<FakeIssue> = {},
  repo = "acme/app",
) => github.add(repo, {
  title: `Do ${key}`, body: `${sections}\n\nPlan: p-1`, assignees: ["ann"], ...fields,
});

describe("publish_plan", () => {
  it("shows the writes in order and changes nothing", async () => {
    const github = new FakePublishGitHub();
    const answer = await plan(github, two);
    assert.equal(answer.state, "ready");
    assert.match(answer.hash!, /^[0-9a-f]{64}$/);
    assert.deepEqual(answer.writes!.map((write) => write.key), ["api", "web"]);
    assert.equal(answer.writes![1].body, `${sections}\nAfter {{api}}.\n\nPlan: p-1`);
    assert.deepEqual(answer.writes![1].blocked_by, ["api"]);
    assert.deepEqual(answer.left, [
      "create api in acme/app",
      "create web in acme/web",
      "add Blocked by api to web",
      "add scope to api",
      "add scope to web",
    ]);
    assert.deepEqual(github.writes(), []);
  });

  it("refuses a manifest of the wrong shape with every problem", async () => {
    const github = new FakePublishGitHub();
    const answer = await plan(github, {
      plan: "no spaces",
      conclusion: " ",
      issues: [
        { key: "a b", repository: "x", title: " t", body: "Plan: x", assignees: [1] },
        { key: "d", repository: "o/r", title: "t\nu", body: "", assignees: [] },
        planned("d"),
        planned("e", "ACME/app", { title: "Do d" }),
        planned("f", "o/r", { title: "x".repeat(201) }),
      ],
      edges: [edge("zz", "nowhere")],
    });
    assert.deepEqual(codes(answer), ["MANIFEST_INVALID"]);
    assert.equal(answer.reasons!.length, 15);
    assert.deepEqual(github.calls, []);
    const empty = await plan(github, { edges: "no" });
    assert.equal(empty.reasons!.length, 4);
  });

  it("refuses more than one request can check", async () => {
    const issues = Array.from({ length: 11 }, (_, at) =>
      planned(`k${at}`, `o/r${at % 4}`, { assignees: [`user${at % 3}`] }));
    const edges = Array.from({ length: 5 }, (_, at) => edge("k0", `o/r#${at + 1}`));
    const answer = await plan(new FakePublishGitHub(), manifestOf(issues, edges));
    assert.equal(answer.reasons!.length, 4);
    assert.match(answer.reasons![0].message, /split the work/);
  });

  it("refuses a body that names an Issue created after it", async () => {
    const answer = await plan(new FakePublishGitHub(), manifestOf([
      planned("a", "acme/app", { body: `${sections} {{b}} {{other}}` }),
      planned("b"),
    ]));
    assert.deepEqual(answer.reasons!.map((reason) => reason.message),
      ["issue a: {{b}} is not created before it"]);
  });

  it("collects every failed check", async () => {
    const github = new FakePublishGitHub();
    github.readOnly.add("acme/web");
    github.registered = ["acme/web"];
    github.unassignable.add("acme/app ann");
    github.add("acme/app", { title: "Do a", user: 7 });
    github.add("acme/app", {
      title: "Do b", state: "closed", state_reason: "not_planned", user: 7,
    });
    const answer = await plan(github, manifestOf(
      [
        planned("a", "acme/app", { body: "none" }),
        planned("b", "acme/app", { assignees: ["ann", "ANN"] }),
        planned("c", "acme/web"),
      ],
      [edge("a", "b"), edge("b", "a")],
    ));
    assert.equal(answer.state, "refused");
    assert.deepEqual(codes(answer), [
      "CYCLE", "DUPLICATE_ISSUE", "NOT_ASSIGNABLE", "REPO_NOT_REGISTERED",
      "REPO_WRITE_REQUIRED", "RULES_LINE_INVALID", "SECTION_MISSING",
    ]);
    assert.equal(
      answer.reasons!.filter((reason) => reason.code === "DUPLICATE_ISSUE").length, 1);
  });

  it("refuses a repository without the App or that the user cannot see", async () => {
    const github = new FakePublishGitHub();
    github.uninstalled.add("acme/app");
    const answer = await plan(github,
      manifestOf([planned("a"), planned("b", "acme/gone")]));
    assert.deepEqual(codes(answer), [
      "PLAN_LOOKUP_INCOMPLETE", "REPO_NOT_REGISTERED", "REPO_WRITE_REQUIRED",
    ]);
    assert.equal(github.objectCalls, 0);
  });

  it("takes only blockers that are in delivery", async () => {
    const github = new FakePublishGitHub();
    const good = { labels: ["scope"], assignees: ["bo"] };
    const upstream = github.add("acme/web", { title: "up" });
    github.add("acme/app", good);
    github.add("acme/app", { ...good, labels: ["scope", "pause"] });
    github.add("acme/app", { ...good, blockedBy: [upstream.id] });
    const of = (...numbers: Array<number | string>) => manifestOf(
      [planned("a")], numbers.map((number) => edge("a", `acme/app#${number}`)));
    assert.equal((await plan(github, of(2))).state, "ready");
    const answer = await plan(github, of(3, 4, 99));
    assert.deepEqual(codes(answer), ["BLOCKER_NOT_IN_DELIVERY"]);
    assert.equal(answer.reasons!.length, 3);
    assert.match(answer.reasons![1].message, /itself blocked by .*acme\/web/);
  });

  it("never takes an unfinished read for nothing published", async () => {
    const incomplete = async (change: (github: FakePublishGitHub) => void) => {
      const github = new FakePublishGitHub();
      change(github);
      const answer = await plan(github, manifestOf([planned("a")]));
      assert.deepEqual(codes(answer), ["PLAN_LOOKUP_INCOMPLETE"]);
    };
    await incomplete((github) => {
      github.search.incomplete = true;
    });
    await incomplete((github) => {
      github.search.total = 101;
    });
    await incomplete((github) => {
      github.search.status = 503;
    });
    await incomplete((github) => {
      github.badListing = true;
    });
    await incomplete((github) => {
      github.fail["GET /repos/acme/app/issues"] = { status: 500 };
    });
  });

  it("refreshes a refused token and reports other read failures", async () => {
    const github = new FakePublishGitHub();
    github.fail["GET /repos/acme/app/issues"] = { status: 401 };
    await assert.rejects(plan(github, two), { code: "USER_TOKEN_INVALID" });
    github.fail = { "GET /repos/acme/app/assignees/ann": { status: 500 } };
    await assert.rejects(plan(github, two), { code: "GITHUB_UNAVAILABLE" });
  });

  it("answers partial without a hash when the reads do not fit", async () => {
    const github = new FakePublishGitHub();
    const answer = await plan(github, two, 41);
    assert.equal(answer.state, "partial");
    assert.equal(answer.hash, undefined);
    assert.deepEqual(answer.checked, ["plan id"]);
    // The object's own call has no room either.
    assert.equal((await plan(github, two, 39)).state, "partial");
    assert.equal(github.objectCalls, 0);
  });

  it("reports Issues of the plan that are not the caller's to continue", async () => {
    const conflict = async (fields: Partial<FakeIssue>, key = "a") => {
      const github = new FakePublishGitHub();
      earlier(github, key, fields);
      const answer = await plan(github, manifestOf([planned("a")]));
      assert.ok(codes(answer).includes("PLAN_CONFLICT"), JSON.stringify(answer));
    };
    await conflict({ user: 7 });
    await conflict({}, "other");
    await conflict({ body: "no line" });
    await conflict({ assignees: [] });
    const github = new FakePublishGitHub();
    earlier(github, "a");
    earlier(github, "a");
    assert.deepEqual(codes(await plan(github, manifestOf([planned("a")]))),
      ["PLAN_CONFLICT"]);
  });

  it("finds an Issue older than the newest page by search", async () => {
    const github = new FakePublishGitHub();
    const old = earlier(github, "a", { labels: ["scope"] });
    for (let at = 0; at < 250; at += 1) {
      github.add("acme/app", { pull: at % 2 === 0 });
    }
    const answer = await plan(github, manifestOf([planned("a")]));
    assert.equal(answer.state, "ready");
    assert.deepEqual(answer.left, []);
    assert.equal(answer.writes![0].url,
      `https://github.com/acme/app/issues/${old.number}`);
    const listed = () => github.calls.filter(
      (call) => call === "GET /repos/acme/app/issues").length;
    assert.equal(listed(), 1);
    // One the search does not know yet is on that page, so no number is read.
    const fresh = earlier(github, "b", { labels: ["scope"] });
    github.unindexed.add(fresh.number);
    github.calls = [];
    await plan(github, manifestOf([planned("b")]));
    assert.equal(listed(), 1);
    assert.ok(github.calls.every((call) => !/\/issues\/\d+$/.test(call)));
  });
});

describe("publish_apply", () => {
  it("creates, links, then scopes the Issues, and a rerun writes nothing", async () => {
    const github = new FakePublishGitHub();
    const answer = await published(github, two);
    assert.equal(answer.state, "published");
    assert.deepEqual(answer.issues, [
      { key: "web", url: "https://github.com/acme/web/issues/2" },
      { key: "api", url: "https://github.com/acme/app/issues/1" },
    ]);
    assert.deepEqual(state(github), done);
    assert.equal(github.issues[1].body, `${sections}\nAfter acme/app#1.\n\nPlan: p-1`);
    assert.deepEqual(github.writes().map((call) => call.split("/").at(-1)),
      ["issues", "issues", "blocked_by", "labels", "labels"]);
    github.calls = [];
    github.issues[0].state = "closed";
    const again = await apply(github, two, answer.hash);
    assert.equal(again.state, "published");
    assert.deepEqual(again.closed, ["https://github.com/acme/app/issues/1"]);
    assert.deepEqual(github.writes(), []);
  });

  it("takes only the previewed manifest", async () => {
    const github = new FakePublishGitHub();
    const { hash } = await plan(github, two);
    await assert.rejects(
      apply(github, manifestOf([planned("a")]), hash!), { code: "PLAN_CHANGED" });
    const invalid = await apply(github, {}, hash!);
    assert.equal(invalid.state, "refused");
    assert.deepEqual(github.writes(), []);
  });

  it("goes on over several calls however little room each has", async () => {
    const github = new FakePublishGitHub();
    const blocker = github.add("acme/app", {
      title: "base", labels: ["scope"], assignees: ["bo"],
    });
    const manifest = manifestOf(two.issues, [
      edge("web", "api"), edge("web", `acme/app#${blocker.number}`),
    ]);
    const { hash } = await plan(github, manifest);
    const seen = new Set<string>();
    for (let used = 49; used >= 0; used -= 1) {
      const answer = await apply(github, manifest, hash!, used);
      seen.add(answer.state);
      if (answer.state === "published") {
        break;
      }
    }
    assert.deepEqual([...seen], ["partial", "published"]);
    assert.deepEqual(state(github).slice(1), [
      { ...done[0], blockedBy: [] },
      { ...done[1], blockedBy: [1002, 1001] },
    ]);
    assert.equal(github.writes().length, 6);
  });

  it("continues from any write whose answer was lost", async () => {
    for (const key of [
      "POST /repos/acme/app/issues",
      "POST /repos/acme/web/issues/2/dependencies/blocked_by",
      "POST /repos/acme/app/issues/1/labels",
    ]) {
      const github = new FakePublishGitHub();
      github.fail[key] = { status: 502, applied: true, times: 1 };
      assert.equal((await published(github, two)).state, "published", key);
      assert.deepEqual(state(github), done, key);
      assert.equal(github.writes().filter((call) => call === key).length, 1, key);
    }
  });

  it("reports an unknown outcome and the next call finishes", async () => {
    const github = new FakePublishGitHub();
    const key = "POST /repos/acme/web/issues";
    github.fail[key] = { status: 500 };
    const answer = await published(github, two);
    assert.equal(answer.state, "unconfirmed");
    assert.equal(answer.operation, "create web in acme/web");
    assert.equal(answer.reason, "GitHub answered 500");
    assert.deepEqual(answer.issues!.map((issue) => issue.key), ["api"]);
    assert.equal(answer.left!.length, 4);
    github.fail = {};
    assert.equal((await apply(github, two, answer.hash)).state, "published");
    assert.deepEqual(state(github), done);
  });

  it("does not send a creation again when it cannot tell what exists", async () => {
    const github = new FakePublishGitHub();
    const { hash } = await plan(github, manifestOf([planned("a")]));
    const key = "POST /repos/acme/app/issues";
    github.fail[key] = { status: 500 };
    github.fail["GET /search/issues"] = { status: 500, times: 0 };
    const context = toolContext(github);
    const fetch = context.deps.fetch;
    context.deps.fetch = (input, init) => {
      if (init?.method === "POST") {
        github.search.status = 500;
      }
      return fetch(input, init);
    };
    const answer = await publishApply(context, token,
      { manifest: manifestOf([planned("a")]), hash }) as Answer;
    assert.equal(answer.state, "unconfirmed");
    assert.match(answer.reason!, /could not be read/);
    assert.equal(github.writes().length, 1);
  });

  it("leaves a refused token to the tool runner", async () => {
    for (const key of [
      "POST /repos/acme/app/issues",
      "GET /repos/acme/app/issues/1",
    ]) {
      const github = new FakePublishGitHub();
      github.fail[key] = { status: 401 };
      await assert.rejects(published(github, two), { code: "USER_TOKEN_INVALID" });
    }
  });

  it("reports what does not read back and adds no scope", async () => {
    const dropped = new FakePublishGitHub();
    dropped.dropAssignees = true;
    const first = await published(dropped, two);
    assert.equal(first.state, "unconfirmed");
    assert.match(first.reason!, /did not read back/);

    const oneWay = new FakePublishGitHub();
    oneWay.oneWay = true;
    const second = await published(oneWay, two);
    assert.match(second.reason!, /blocking list lacks/);
    // The edge now reads in Blocked by, and is still verified before any scope.
    const third = await apply(oneWay, two, second.hash);
    assert.equal(third.state, "unconfirmed");
    assert.match(third.reason!, /blocking list lacks/);
    assert.ok(oneWay.issues.every((issue) => issue.labels.length === 0));

    const unlabelled = new FakePublishGitHub();
    unlabelled.fail["POST /repos/acme/app/issues/1/labels"] =
      { status: 200 };
    const fourth = await published(unlabelled, two);
    assert.match(fourth.reason!, /did not read back with scope/);
  });

  it("writes nothing more once a created Issue is closed or edited", async () => {
    for (const [change, code] of [
      [{ state: "closed" }, "PLAN_ISSUE_CLOSED"],
      [{ body: "Plan: p-1" }, "PLAN_CONFLICT"],
    ] as const) {
      const github = new FakePublishGitHub();
      const { hash } = await plan(github, two);
      earlier(github, "api", change);
      const answer = await apply(github, two, hash!);
      assert.equal(answer.state, "refused");
      assert.deepEqual(codes(answer), [code]);
      assert.equal(answer.issues!.length, 1);
      assert.deepEqual(github.writes(), []);
    }
  });

  it("verifies edges an earlier run added before any scope", async () => {
    const github = new FakePublishGitHub();
    const blocker = github.add("acme/app", {
      title: "base", labels: ["scope"], assignees: ["bo"],
    });
    const manifest = manifestOf([planned("a"), planned("b")],
      [edge("a", `acme/app#${blocker.number}`), edge("b", "acme/app#1")]);
    const { hash } = await plan(github, manifest);
    earlier(github, "a", { blockedBy: [blocker.id] });
    earlier(github, "b", { blockedBy: [blocker.id] });
    const answer = await apply(github, manifest, hash!);
    assert.equal(answer.state, "published");
    assert.deepEqual(github.writes().map((call) => call.split("/").at(-1)),
      ["labels", "labels"]);
    // The blocker's list is read once for both edges.
    const reads = github.calls
      .filter((call) => call.endsWith("/1/dependencies/blocking"));
    assert.equal(reads.length, 1);
  });

  it("adds scope to a paused Issue and reads edges no more once scoped", async () => {
    const github = new FakePublishGitHub();
    const api = earlier(github, "api", { labels: ["scope"] });
    const web = earlier(github, "web", {
      labels: ["pause"],
      body: `${sections}\nAfter acme/app#1.\n\nPlan: p-1`,
      blockedBy: [api.id],
    }, "acme/web");
    github.oneWay = true;
    const { hash } = await plan(github, two);
    const answer = await apply(github, two, hash!);
    assert.equal(answer.state, "published");
    assert.deepEqual(web.labels, ["pause", "scope"]);
    assert.deepEqual(github.writes(), ["POST /repos/acme/web/issues/2/labels"]);
  });

  const largest = async (line: string) => {
    const github = new FakePublishGitHub();
    github.repoIds = { "acme/app": 1, "acme/web": 2, "acme/lib": 3 };
    github.projects =
      [{ id: "p", latest: 1, repos: [{ id: 1 }, { id: 2 }, { id: 3 }] }];
    github.rules = [
      { id: "R1.1", deleted: false }, { id: "R1.2", deleted: false },
    ];
    const body = `${headings}\n\nProposal rules: ${line}`;
    github.repos.add("acme/lib");
    github.registered.push("acme/lib");
    const repos = ["acme/app", "acme/web", "acme/lib"];
    const base = github.add("acme/app", {
      title: "base", labels: ["scope"], assignees: ["bo"],
    });
    const issues = Array.from({ length: 10 }, (_, at) =>
      planned(`k${at}`, repos[at % 3],
        { body, assignees: at < 3 ? ["ann", "bo"] : ["ann"] }));
    const edges = issues.slice(1).map((issue, at) => edge(issue.key, `k${at}`));
    const outside = edge("k0", `acme/app#${base.number}`);
    const manifest = manifestOf(issues, [...edges, outside]);
    const { hash } = await plan(github, manifest);
    let answer = { state: "partial" } as Answer;
    let calls = 0;
    // Two subrequests go to the sign-in before a tool runs.
    for (; answer.state === "partial" && calls < 30; calls += 1) {
      const before = github.calls.length;
      answer = await apply(github, manifest, hash!, 2);
      assert.ok(github.calls.length - before <= 48);
    }
    assert.equal(answer.state, "published", JSON.stringify(answer));
    assert.equal(github.writes().length, 30);
    assert.ok(github.issues.every((issue) => issue.labels.includes("scope")));
    assert.ok(calls > 1);
    return github;
  };

  it("keeps the largest manifest moving within the limit", async () => {
    assert.deepEqual((await largest("none")).ruleCalls, []);
  });

  it("publishes the largest manifest that names rule ids", async () => {
    const { ruleCalls } = await largest("R1.1, R1.2");
    assert.ok(ruleCalls.length > 0);
    assert.deepEqual(ruleCalls[0].map(({ repo }) => repo), [1, 2, 3]);
  });
});

const manualBody = manualSections.map((name) => `## ${name}\n\ntext`).join("\n\n");

/** One manual Issue that two automatic Issues wait on. */
const withManual = manifestOf(
  [
    planned("a"),
    planned("m", "acme/app", { body: manualBody, manual: true }),
    planned("b"),
  ],
  [edge("a", "m"), edge("b", "m")],
);

const manualState = (github: FakePublishGitHub) =>
  github.issues.map(({ title, labels }) => ({ title, labels }));

const manualDone = [
  { title: "Do m", labels: [] },
  { title: "Do a", labels: ["scope"] },
  { title: "Do b", labels: ["scope"] },
];

/** The manual Issue as an earlier run left it. */
const earlierManual = (github: FakePublishGitHub, fields: Partial<FakeIssue> = {}) =>
  earlier(github, "m", { body: `${manualBody}\n\nPlan: p-1`, ...fields });

describe("manual Issues", () => {
  it("are previewed as manual and never listed for scope", async () => {
    const github = new FakePublishGitHub();
    const answer = await plan(github, withManual);
    assert.equal(answer.state, "ready");
    assert.deepEqual(answer.writes!.map((write) => [write.key, write.label]), [
      ["m", "manual, no `scope`"], ["a", "scope"], ["b", "scope"],
    ]);
    assert.deepEqual(answer.left, [
      "create m in acme/app",
      "create a in acme/app",
      "create b in acme/app",
      "add Blocked by m to a",
      "add Blocked by m to b",
      "add scope to a",
      "add scope to b",
    ]);
    assert.deepEqual(github.writes(), []);
  });

  it("need the manual headings and not the development ones", async () => {
    const github = new FakePublishGitHub();
    const wrong = manifestOf([
      planned("m", "acme/app", { manual: true }),
      planned("a", "acme/app", { body: manualBody }),
    ]);
    const answer = await plan(github, wrong);
    assert.deepEqual(codes(answer), ["RULES_LINE_INVALID", "SECTION_MISSING"]);
    assert.equal(answer.reasons!.length, 3 + 5 + 1);
  });

  it("take only true or false as the flag, and keep older hashes", async () => {
    const github = new FakePublishGitHub();
    const bad = await plan(github, manifestOf([planned("m", "acme/app",
      { manual: "yes" as unknown as true })]));
    assert.deepEqual(bad.reasons, [{
      code: "MANIFEST_INVALID", message: "issue m: manual must be true or false",
    }]);
    const plain = await plan(github, manifestOf([planned("m")]));
    const off = await plan(github, manifestOf([
      { ...planned("m"), manual: false as unknown as true }]));
    assert.equal(off.hash, plain.hash);
  });

  it("are created and linked without scope, and a rerun writes nothing", async () => {
    const github = new FakePublishGitHub();
    const answer = await published(github, withManual);
    assert.equal(answer.state, "published");
    assert.deepEqual(manualState(github), manualDone);
    assert.deepEqual(github.issues.map((issue) => issue.blockedBy),
      [[], [1001], [1001]]);
    assert.deepEqual(github.writes().map((call) => call.split("/").at(-1)),
      ["issues", "issues", "issues", "blocked_by", "blocked_by", "labels", "labels"]);
    github.calls = [];
    const again = await apply(github, withManual, answer.hash);
    assert.equal(again.state, "published");
    assert.deepEqual(github.writes(), []);
  });

  it("may wait on an automatic Issue", async () => {
    const github = new FakePublishGitHub();
    const manifest = manifestOf([
      planned("a"),
      planned("m", "acme/app", { body: manualBody, manual: true }),
    ], [edge("m", "a")]);
    assert.equal((await published(github, manifest)).state, "published");
    assert.deepEqual(manualState(github), [
      { title: "Do a", labels: ["scope"] }, { title: "Do m", labels: [] },
    ]);
    assert.deepEqual(github.issues[1].blockedBy, [1001]);
  });

  it("are found again after an interruption at any write", async () => {
    for (const key of [
      "POST /repos/acme/app/issues",
      "POST /repos/acme/app/issues/2/dependencies/blocked_by",
      "POST /repos/acme/app/issues/3/labels",
    ]) {
      const github = new FakePublishGitHub();
      github.fail[key] = { status: 502, applied: true, times: 1 };
      assert.equal((await published(github, withManual)).state, "published", key);
      assert.deepEqual(manualState(github), manualDone, key);
      assert.equal(github.issues.length, 3, key);
    }
  });

  it("let a rerun add the missing edges and scope after a stop", async () => {
    const github = new FakePublishGitHub();
    const { hash } = await plan(github, withManual);
    const m = earlierManual(github);
    earlier(github, "a", { blockedBy: [m.id] });
    earlier(github, "b");
    const answer = await apply(github, withManual, hash!);
    assert.equal(answer.state, "published");
    assert.deepEqual(github.writes(), [
      "POST /repos/acme/app/issues/3/dependencies/blocked_by",
      "POST /repos/acme/app/issues/2/labels",
      "POST /repos/acme/app/issues/3/labels",
    ]);
    assert.deepEqual(manualState(github), manualDone);
  });

  it("do not stop a rerun when a person closed or edited them", async () => {
    for (const change of [
      { state: "closed" },
      { state: "closed", labels: ["delivered"] },
      { body: "A person's own text.\n\nPlan: p-1", assignees: ["bo"] },
    ]) {
      const github = new FakePublishGitHub();
      const { hash } = await plan(github, withManual);
      const m = earlierManual(github, change);
      earlier(github, "a", { blockedBy: [m.id] });
      earlier(github, "b");
      const answer = await apply(github, withManual, hash!);
      assert.equal(answer.state, "published", JSON.stringify(change));
      assert.deepEqual(github.writes(), [
        "POST /repos/acme/app/issues/3/dependencies/blocked_by",
        "POST /repos/acme/app/issues/2/labels",
        "POST /repos/acme/app/issues/3/labels",
      ], JSON.stringify(change));
      assert.equal(github.issues[0].blockedBy.length, 0);
      assert.equal(github.issues.length, 3);
      assert.ok(!github.issues[0].labels.includes("scope"));
    }
  });

  it("add an edge to a manual Issue that has lost it", async () => {
    const github = new FakePublishGitHub();
    const manifest = manifestOf([
      planned("a"),
      planned("m", "acme/app", { body: manualBody, manual: true }),
    ], [edge("m", "a")]);
    const { hash } = await plan(github, manifest);
    earlier(github, "a", { labels: ["scope"] });
    earlierManual(github, { labels: ["scope"] });
    const answer = await apply(github, manifest, hash!);
    assert.equal(answer.state, "published");
    assert.deepEqual(github.issues[1].blockedBy, [1001]);
    assert.deepEqual(github.writes(),
      ["POST /repos/acme/app/issues/2/dependencies/blocked_by"]);
  });

  it("may wait on an existing manual Issue, marked in the preview", async () => {
    const github = new FakePublishGitHub();
    const open = github.add("acme/app", { title: "by hand", assignees: ["bo"] });
    const manifest = manifestOf([planned("a")], [edge("a", `acme/app#${open.number}`)]);
    const answer = await plan(github, manifest);
    assert.equal(answer.state, "ready");
    assert.deepEqual(answer.writes![0].blocked_by,
      [`acme/app#${open.number} (existing manual Issue)`]);
    const done = await apply(github, manifest, answer.hash!);
    assert.equal(done.state, "published");
    const created = github.issues.find((issue) => issue.title === "Do a")!;
    assert.deepEqual(created.blockedBy, [open.id]);
    assert.deepEqual(created.labels, ["scope"]);
    const writes = github.writes().map((call) => call.split("/").at(-1));
    assert.ok(writes.indexOf("blocked_by") < writes.indexOf("labels"));
  });

  it("refuse an existing blocker that is not a manual Issue in delivery", async () => {
    const cases: Array<Record<string, unknown>> = [
      { labels: ["pending"] },
      { labels: ["pause"] },
      { labels: ["request"] },
      { assignees: [] },
      { state: "closed" },
      { pull: true },
    ];
    for (const fields of cases) {
      const github = new FakePublishGitHub();
      const loose = github.add("acme/app", { assignees: ["bo"], ...fields });
      const manifest =
        manifestOf([planned("a")], [edge("a", `acme/app#${loose.number}`)]);
      const answer = await plan(github, manifest);
      assert.deepEqual(codes(answer), ["BLOCKER_NOT_IN_DELIVERY"],
        JSON.stringify(fields));
    }
  });

  it("accept an automatic blocker that an open manual Issue blocks", async () => {
    const github = new FakePublishGitHub();
    const manual = github.add("acme/app", { assignees: ["bo"] });
    const auto = github.add("acme/app", { assignees: ["bo"], labels: ["scope"] });
    auto.blockedBy = [manual.id];
    const manifest = manifestOf([planned("a")], [edge("a", `acme/app#${auto.number}`)]);
    assert.equal((await plan(github, manifest)).state, "ready");
    manual.labels = ["pause"];
    assert.deepEqual(codes(await plan(github, manifest)), ["BLOCKER_NOT_IN_DELIVERY"]);
  });
});

describe("the publish tools", () => {
  const named = (name: string) =>
    tools.find((tool) => tool.definition.name === name)!;

  it("are registered, with the manifest as one object", async () => {
    const github = new FakePublishGitHub();
    const { inputSchema } = named("publish_plan").definition;
    assert.equal(badArgument(inputSchema, { manifest: two }), undefined);
    for (const manifest of [null, [], "x"]) {
      assert.equal(badArgument(inputSchema, { manifest }), "manifest");
    }
    const preview = await named("publish_plan").run(
      toolContext(github), token, { manifest: two }) as {
      structuredContent: Answer;
    };
    const { hash } = preview.structuredContent;
    const applied = await named("publish_apply").run(
      toolContext(github), token, { manifest: two, hash }) as {
      structuredContent: Answer;
    };
    assert.equal(applied.structuredContent.state, "published");
    assert.equal(github.issues[0].user, ann);
  });
});
