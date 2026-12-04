import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { failure } from "../github/fake-github.test.ts";
import { fakeWorld, type WorldIssue } from "../github/fake-world.test.ts";
import { readInstallationRepositories } from "../github/index.ts";
import { codeOf } from "./pending.ts";
import { publishRequestPlan, type PublishScope } from "./scope-publish.ts";
import type { PlannedIssue, RequestPlan } from "./scope-roles.ts";

// Which URL blockers publication accepts, and the Issues a planned request stands for.

const requestUrl = "https://github.com/acme/app/issues/1";
const url = (path: string) => `https://github.com/acme/${path}`;
const listing = "/installation/repositories";
const bodyOf = (title: string) => `${title}, in detail.\n\nOrigin: ${requestUrl}`;

function fresh(
  key: string,
  repository: string,
  title: string,
  blockedBy: string[] = [],
): PlannedIssue {
  return { key, repository, title, body: bodyOf(title), blockedBy };
}

function reuse(key: string, url: string, blockedBy: string[] = []): PlannedIssue {
  return { key, reuse: url, blockedBy };
}

function setup() {
  const world = fakeWorld();
  const request = world.add({
    repo: "app",
    number: 1,
    title: "Please add X",
    labels: ["request"],
    assignees: ["taco"],
  });
  world.add({ repo: "lib", number: 50, title: "Existing work", body: "Other." });
  world.add({ repo: "app", number: 3, title: "App work", body: "Other." });
  const logs: string[] = [];
  const scope: PublishScope = {
    client: world.github.client,
    issue: { owner: "acme", repo: "app", number: 1 },
    assignees: ["taco"],
    log: (line) => logs.push(line),
    recheck: () => Promise.resolve("scope"),
  };
  const publish = (issues: PlannedIssue[]) => {
    const plan: RequestPlan = {
      request: requestUrl,
      investigation: "Feasible.",
      report: "r",
      issues,
    };
    return publishRequestPlan(scope, plan);
  };
  const writes = () =>
    world.github.writes().map((call) => `${call.method} ${call.path}`);
  return { world, request, logs, scope, publish, writes };
}

type Setup = ReturnType<typeof setup>;

/** A Worker-route publication: the registered repositories can be listed. */
function registered(names: string[] = ["acme/app", "acme/lib", "Acme/Core"]) {
  const t = setup();
  t.world.installation.push(...names);
  t.scope.registeredRepositories = () => readInstallationRepositories(t.scope.client);
  const listed = () => t.world.github.calls.filter((call) => call.path === listing);
  return { ...t, listed };
}

/** acme/core#889, a request that closed after publishing. */
function publishedRequest(t: Setup, stateReason = "completed") {
  return t.world.add({
    repo: "core",
    number: 889,
    state: "closed",
    stateReason,
    labels: ["request"],
  });
}

/** An Issue whose body names `request` as its origin. */
function from(
  t: Setup,
  request: WorldIssue,
  fields: Partial<WorldIssue> & { repo: string; number: number },
) {
  return t.world.add({
    body: `Work.\n\nOrigin: ${t.world.url(request)}`,
    labels: ["scope"],
    ...fields,
  });
}

/** The same, closed as `delivered`. */
function delivered(t: Setup, request: WorldIssue, repo: string, number: number) {
  return from(t, request, {
    repo,
    number,
    state: "closed",
    stateReason: "completed",
    labels: ["scope", "delivered"],
  });
}

const blockedOn = (blocker: string) => [fresh("p", "acme/lib", "P", [blocker])];

/** The reasons of a publication stopped before any write. */
async function blocked(t: Setup, issues: PlannedIssue[]) {
  const outcome = await t.publish(issues);
  assert.ok(outcome.kind === "person");
  assert.equal(outcome.verdict, "PUBLICATION_BLOCKED");
  assert.deepEqual(t.writes(), []);
  return outcome.reason;
}

describe("publishRequestPlan URL blockers", () => {
  it("lists the registered repositories only for another repository", async () => {
    const t = registered();
    const outcome = await t.publish(blockedOn(url("app/issues/3")));
    assert.equal(outcome.kind, "published");
    assert.deepEqual(t.listed(), []);
  });

  it("links a blocker in another registered repository", async () => {
    const t = registered();
    const other = t.world.add({ repo: "core", number: 5 });
    const second = t.world.add({ repo: "core", number: 6 });
    const outcome = await t.publish([
      fresh("p", "acme/lib", "P", [t.world.url(other)]),
      fresh("q", "acme/app", "Q", [t.world.url(other), t.world.url(second)]),
    ]);
    assert.equal(outcome.kind, "published");
    assert.deepEqual(t.world.get("acme/lib#51").blockedBy, ["acme/core#5"]);
    const both = ["acme/core#5", "acme/core#6"];
    assert.deepEqual(t.world.get("acme/app#4").blockedBy, both);
    assert.equal(t.listed().length, 1);
  });

  it("names an unregistered repository and reads nothing from it", async () => {
    const t = registered();
    t.world.add({ repo: "secret", number: 5 });
    const reason = await blocked(t, blockedOn(url("secret/issues/5")));
    assert.equal(
      reason,
      `p is Blocked by ${url("secret/issues/5")}, in acme/secret, which is not ` +
        "registered with the Worker for this installation.",
    );
    const read = t.world.github.calls.filter(
      (call) =>
        call.path.includes("/secret/") || JSON.stringify(call.body)?.includes("secret"),
    );
    assert.deepEqual(read, []);
  });

  it("keeps the plan's repositories without a registered list", async () => {
    const t = setup();
    t.world.add({ repo: "core", number: 5 });
    const reason = await blocked(t, blockedOn(url("core/issues/5")));
    assert.equal(
      reason,
      `p is Blocked by ${url("core/issues/5")}, outside the repositories of the plan.`,
    );
  });

  it("throws when the registered repositories cannot be listed", async () => {
    const t = registered();
    t.world.hook = (request, apply) =>
      request.path === listing ? failure(403) : apply();
    await assert.rejects(
      t.publish(blockedOn(url("core/issues/5"))),
      (error) => codeOf(error) === "GITHUB_READ_FAILED",
    );
    assert.deepEqual(t.writes(), []);
  });

  it("links a published request's open Issues instead of the request", async () => {
    const t = registered();
    const request = publishedRequest(t);
    from(t, request, { repo: "core", number: 891 });
    from(t, request, { repo: "lib", number: 40 });
    delivered(t, request, "core", 892);
    // Neither an unrelated Issue nor a nested request with the line was published.
    from(t, request, { repo: "core", number: 893, labels: [] });
    from(t, request, { repo: "core", number: 894, labels: ["request"] });
    const outcome = await t.publish([
      fresh("p", "acme/lib", "P", [t.world.url(request), url("core/issues/891")]),
    ]);
    assert.equal(outcome.kind, "published");
    assert.deepEqual(t.world.get("acme/lib#51").blockedBy.toSorted(), [
      "acme/core#891",
      "acme/lib#40",
    ]);
    assert.equal(
      t.writes().filter((write) => write.endsWith("/dependencies/blocked_by")).length,
      2,
    );
    const replaced = t.logs.filter((line) => line.includes("is a request"));
    assert.equal(replaced.length, 1);
    assert.match(replaced[0], /889 is a request; using the Issues it published instead:/);
  });

  it("adds no edge when everything the request published is delivered", async () => {
    const t = registered();
    const request = publishedRequest(t);
    delivered(t, request, "core", 891);
    const outcome = await t.publish(blockedOn(t.world.url(request)));
    assert.equal(outcome.kind, "published");
    assert.deepEqual(t.world.get("acme/lib#51").blockedBy, []);
    assert.ok(t.logs.some((line) => line.includes("are all delivered")));
  });

  for (const [name, labels] of [
    ["with scope", ["request", "scope"]],
    ["closed as delivered", ["request", "delivered"]],
  ] as const) {
    it(`keeps a request ${name} as an ordinary blocker`, async () => {
      const t = registered();
      const other = t.world.add({
        repo: "core",
        number: 5,
        labels: [...labels],
        ...(name === "with scope" ? {} : { state: "closed", stateReason: "completed" }),
      });
      const outcome = await t.publish(blockedOn(t.world.url(other)));
      assert.equal(outcome.kind, "published");
      assert.deepEqual(t.world.get("acme/lib#51").blockedBy, ["acme/core#5"]);
    });
  }

  it("is blocked by a request that has not published, even partly", async () => {
    const t = registered();
    const request = t.world.add({ repo: "core", number: 889, labels: ["request"] });
    from(t, request, { repo: "core", number: 891 });
    const reason = await blocked(t, blockedOn(t.world.url(request)));
    assert.equal(
      reason,
      `p is Blocked by ${t.world.url(request)}, a request that has not published its ` +
        "Issues yet. Remove `pending` after it has.",
    );
  });

  for (const [name, stateReason, published, why] of [
    ["closed as not planned", "not_planned", [], /closed as not_planned without/],
    ["without Issues", "completed", [], /completed with no published Issue/],
    ["with undelivered Issues", "completed", [["delivered"], []], /not all as/],
  ] as const) {
    it(`is blocked by a request ${name}`, async () => {
      const t = registered();
      const request = publishedRequest(t, stateReason);
      published.forEach((labels, i) => {
        from(t, request, {
          repo: "core",
          number: 891 + i,
          state: "closed",
          stateReason: "completed",
          labels: ["scope", ...labels],
        });
      });
      const reason = await blocked(t, blockedOn(t.world.url(request)));
      assert.ok(reason.startsWith(`p is Blocked by ${t.world.url(request)}, a request `));
      assert.match(reason, why);
      assert.match(reason, /will never clear the Issue; the plan needs another/);
    });
  }

  it("is blocked by the plan's own request", async () => {
    const t = registered();
    const reason = await blocked(t, blockedOn(requestUrl));
    assert.ok(reason.startsWith(`p is Blocked by ${requestUrl}, this request itself`));
  });

  it("checks the repository of every Issue a request published", async () => {
    const t = registered();
    const request = publishedRequest(t);
    from(t, request, { repo: "secret", number: 1 });
    const reason = await blocked(t, blockedOn(t.world.url(request)));
    assert.equal(
      reason,
      `p is Blocked by ${t.world.url(request)}, a request that published ` +
        `${url("secret/issues/1")}, in acme/secret, which is not registered with the ` +
        "Worker for this installation.",
    );
  });

  it("compares a reused Issue by its resolved edges", async () => {
    const t = registered();
    const request = publishedRequest(t);
    from(t, request, { repo: "core", number: 891 });
    const own = t.world.add({
      repo: "lib",
      number: 7,
      title: "Earlier",
      body: bodyOf("E"),
      labels: ["scope"],
      blockedBy: ["acme/core#891"],
    });
    const issues = [reuse("own", t.world.url(own), [t.world.url(request)])];
    assert.equal((await t.publish(issues)).kind, "published");
    assert.deepEqual(own.blockedBy, ["acme/core#891"]);

    from(t, request, { repo: "core", number: 892 });
    t.request.state = "open";
    const outcome = await t.publish(issues);
    assert.ok(outcome.kind === "person");
    assert.equal(outcome.verdict, "REPLAN_REQUIRED");
    assert.match(outcome.reason, /adds Blocked by .*core\/issues\/892\.$/);
  });

  it("follows a request's published Issue in the cycle walk", async () => {
    const t = registered();
    const moved = t.world.add({ repo: "app", number: 20, blockedBy: ["acme/app#1"] });
    const request = publishedRequest(t);
    from(t, request, { repo: "core", number: 891, blockedBy: ["acme/app#20"] });
    const reason = await blocked(t, blockedOn(t.world.url(request)));
    assert.ok(reason.startsWith(`${t.world.url(moved)} is already upstream of p (new)`));
  });

  it("does not follow an unusable blocker in the cycle walk", async () => {
    const t = registered();
    t.world.add({ repo: "app", number: 20, blockedBy: ["acme/app#1"] });
    const request = t.world.add({
      repo: "core",
      number: 889,
      labels: ["request"],
      blockedBy: ["acme/app#20"],
    });
    const reason = await blocked(t, blockedOn(t.world.url(request)));
    assert.doesNotMatch(reason, /upstream/);
  });
});
