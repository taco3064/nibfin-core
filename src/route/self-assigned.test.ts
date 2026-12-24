import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { failure, fakeActor, rejection } from "../github/fake-github.test.ts";
import {
  assigned,
  type FakeIssue,
  fakeIssue,
  fakeIssues,
  routeIssue,
} from "../stages/fake-job.test.ts";
import { fakeWorker } from "../stages/fake-worker.test.ts";
import { assignedOwnWork } from "./self-assigned.ts";

const issue = { owner: "acme", repo: "app", number: 1 };
const ann = { id: 7, login: "ann" };
const bob = { id: 8, login: "bob" };
const app = fakeActor.id;
const url = (at: string) => `https://github.com/acme/${at.replace("#", "/issues/")}`;
const origin = (...at: string[]) =>
  ["Work.", "", ...at.map((one) => `Origin: ${url(one)}`)].join("\r\n");

/** A `request` Issue `acme/<repo>#<number>` of Assignee ann. */
function request(overrides: Partial<FakeIssue> = {}): FakeIssue {
  return fakeIssue({ number: 2, labels: ["request"], assignees: [ann], ...overrides });
}

/** acme/app#1 of ann, by default split by the App from the request acme/app#2. */
function world(main: Partial<FakeIssue> = {}, requests = [request()]) {
  const issues = fakeIssues(
    fakeIssue({
      assignees: [ann],
      author: app,
      body: origin("app#2"),
      events: [assigned(ann.id, app)],
      ...main,
    }),
  );
  for (const one of requests) {
    routeIssue(issues.github, one, []);
  }
  const runner = fakeWorker(issues.github.client);
  const decide = () => assignedOwnWork(runner.scope, issue, ann.id);
  /** The Issue paths read, without the retries of one read. */
  const paths = () => [...new Set(issues.github.calls.map((call) => call.path))];
  return { issues, runner, decide, paths };
}

const events = "/repos/acme/app/issues/1/events";
const own = "/repos/acme/app/issues/1";

describe("assignedOwnWork", () => {
  it("accepts a self-assignment and reads nothing else", async () => {
    const t = world({ events: [assigned(ann.id, ann.id)] });
    assert.equal(await t.decide(), true);
    assert.deepEqual(t.paths(), [events]);
    assert.deepEqual(t.runner.logs, []);
  });

  it("decides by the assignment now in force", async () => {
    const lost = world({
      events: [assigned(ann.id, ann.id), assigned(ann.id, bob.id)],
    });
    assert.equal(await lost.decide(), false);
    const took = world({
      events: [assigned(ann.id, bob.id), assigned(ann.id, ann.id)],
    });
    assert.equal(await took.decide(), true);
  });

  it("asks after another person or App assigned, without reading on", async () => {
    for (const assigner of [bob.id, 901]) {
      const t = world({ events: [assigned(ann.id, assigner)] });
      assert.equal(await t.decide(), false);
      assert.deepEqual(t.paths(), [events]);
      assert.deepEqual(t.runner.logs, []);
    }
  });

  it("accepts the App's Issue from the Assignee's request, open or closed", async () => {
    for (const state of ["open", "closed"] as const) {
      const t = world({}, [request({ state })]);
      assert.equal(await t.decide(), true);
      assert.deepEqual(t.runner.logs, []);
    }
  });

  it("reads a request in another repository", async () => {
    const t = world({ body: origin("lib#2") }, [request({ repo: "lib" })]);
    assert.equal(await t.decide(), true);
    assert.deepEqual(t.paths(), [events, own, "/repos/acme/lib/issues/2"]);
  });

  it("asks for an Issue a person wrote with such a line", async () => {
    for (const author of [bob.id, undefined]) {
      const t = world({ author });
      assert.equal(await t.decide(), false);
      assert.deepEqual(t.paths(), [events, own]);
    }
  });

  it("asks without a whole Origin line naming a github.com Issue", async () => {
    const body = [
      `See Origin: ${url("app#2")}`,
      `Origin: ${url("app#2")} and more`,
      "Origin: https://example.com/acme/app/issues/2",
      "Origin: https://github.com/acme/../issues/2",
      "Origin: https://github.com/acme/app/pull/2",
    ].join("\n");
    for (const text of [body, null]) {
      const t = world({ body: text });
      assert.equal(await t.decide(), false);
      assert.deepEqual(t.paths(), [events, own]);
    }
  });

  it("asks when the named Issue is no request of the Assignee", async () => {
    for (const other of [{ labels: ["scope"] }, { assignees: [bob] }]) {
      const t = world({}, [request(other)]);
      assert.equal(await t.decide(), false);
      assert.deepEqual(t.runner.logs, []);
    }
  });

  it("asks when the named number is a pull request", async () => {
    const t = world();
    t.issues.github.routes.set("GET /repos/acme/app/issues/2", {
      data: { labels: ["request"], assignees: [ann], pull_request: {} },
    });
    assert.equal(await t.decide(), false);
  });

  it("checks every Origin line once and takes one that qualifies", async () => {
    const body = origin("app#3", "app#3", "lib#2");
    const t = world({ body }, [
      request({ number: 3, assignees: [bob] }),
      request({ repo: "lib" }),
    ]);
    assert.equal(await t.decide(), true);
    assert.equal(t.issues.github.calls.length, 4);
  });

  it("logs an unreadable request and checks the others", async () => {
    const t = world({ body: origin("hidden#4", "app#2") });
    t.issues.github.routes.set("GET /repos/acme/hidden/issues/4", failure(404));
    assert.equal(await t.decide(), true);
    assert.equal(t.runner.logs.length, 1);
    assert.match(t.runner.logs[0], /^acme\/app#1: read acme\/hidden#4: .*HTTP 404/);
  });

  it("asks when the only request cannot be read", async () => {
    const t = world({ body: origin("hidden#4") });
    t.issues.github.routes.set("GET /repos/acme/hidden/issues/4", failure(404));
    assert.equal(await t.decide(), false);
    assert.equal(t.runner.logs.length, 1);
  });

  it("asks and logs the cause when a read of the Issue fails", async () => {
    for (const [route, cause] of [
      [`GET ${events}`, /list events of acme\/app#1: .*HTTP 500/],
      [`GET ${own}`, /read acme\/app#1: .*HTTP 500/],
    ] as const) {
      const t = world();
      t.issues.github.routes.set(route, failure(500));
      assert.equal(await t.decide(), false);
      assert.equal(t.runner.logs.length, 1);
      assert.match(t.runner.logs[0], cause);
    }
  });

  it("asks and logs a missing event or assigner", async () => {
    const bare = { ...assigned(ann.id, app), assigner: undefined };
    for (const [items, cause] of [
      [[], /no assigned event/],
      [[bare], /no assigner in the event/],
    ] as const) {
      const t = world({ events: [...items] });
      assert.equal(await t.decide(), false);
      assert.equal(t.runner.logs.length, 1);
      assert.match(t.runner.logs[0], /^acme\/app#1: cannot tell who assigned /);
      assert.match(t.runner.logs[0], cause);
    }
  });

  it("lets an error other than a failed read propagate", async () => {
    const t = world();
    // An answer without labels breaks the parsing, which is no failed read.
    t.issues.github.routes.set(`GET ${own}`, { data: { user: { id: app } } });
    const error = await rejection(t.decide());
    assert.ok(error instanceof TypeError);
  });
});
