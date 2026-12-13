// The `Proposal rules:` line checks of `publish_plan` and `publish_apply`.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import "./fake-cloudflare.test.ts";
import {
  FakePublishGitHub,
  token,
  toolContext,
} from "./fake-publish.test.ts";
import { requiredSections } from "../github/publish-steps.ts";

const { publishApply, publishPlan } = await import("./mcp-publish.ts");

let logMock: ReturnType<typeof mock.method>;
beforeEach(() => {
  logMock = mock.method(console, "log", () => {});
});
afterEach(() => logMock.mock.restore());

const body = (line: string) =>
  [...requiredSections.map((name) => `## ${name}\n\ntext`), line].join("\n\n");

const issue = (key: string, line: string, repository = "acme/app") => ({
  key, repository, title: `Do ${key}`, body: body(line), assignees: ["ann"],
});

const manifest = (...issues: object[]) =>
  ({ plan: "p-1", conclusion: "PLAN_READY", issues, edges: [] });

interface Answer {
  state: string;
  reasons?: Array<{ code: string; message: string }>;
  notes?: string[];
  hash?: string;
}

const plan = async (github: FakePublishGitHub, made: object, used = 0) =>
  await publishPlan(
    toolContext(github, used), token, { manifest: made }) as Answer;

/** acme/app and acme/web are in one project whose Proposal has R1.1 to R1.3. */
function world(): FakePublishGitHub {
  const github = new FakePublishGitHub();
  github.repoIds = { "acme/app": 1, "acme/web": 2 };
  github.projects = [{ id: "p", latest: 3, repos: [{ id: 1 }, { id: 2 }] }];
  github.rules = [
    { id: "R1.1", deleted: false },
    { id: "R1.2", deleted: false },
    { id: "R1.3", deleted: true },
  ];
  return github;
}

const messages = ({ reasons = [] }: Answer) =>
  reasons.map(({ code, message }) => `${code} ${message}`);

describe("publish_plan rules lines", () => {
  it("accepts known ids and none", async () => {
    const github = world();
    const answer = await plan(github, manifest(
      issue("a", "Proposal rules: R1.1, R1.2"),
      issue("b", "Proposal rules: none"),
    ));
    assert.equal(answer.state, "ready");
    assert.equal(answer.notes, undefined);
    // One call of the installation asks about both, with the registrations.
    assert.deepEqual(github.ruleCalls, [[{ repo: 1, ids: ["R1.1", "R1.2"] }]]);
  });

  it("refuses missing, malformed, unknown and deleted, and writes nothing", async () => {
    const github = world();
    const answer = await plan(github, manifest(
      issue("a", ""),
      issue("b", "Proposal rules: R1.1-R1.2"),
      issue("c", "Proposal rules: R1.1, R7.1"),
      issue("d", "Proposal rules: R1.3", "acme/web"),
    ));
    assert.equal(answer.state, "refused");
    const found = messages(answer);
    assert.equal(found.length, 4);
    assert.match(found[0], /^RULES_LINE_INVALID a: the body lacks the line/);
    assert.match(found[1], /^RULES_LINE_INVALID b: .*malformed/);
    assert.equal(found[2], "RULE_UNKNOWN c: the line names R7.1, which the " +
      "Proposal (version 3) does not have");
    assert.equal(found[3], "RULE_UNKNOWN d: the line names R1.3, which the " +
      "Proposal (version 3) marks as deleted");
    assert.deepEqual(github.writes(), []);
    // One call serves both repositories of the installation.
    assert.equal(github.ruleCalls.length, 1);
    assert.deepEqual(github.ruleCalls[0].map(({ repo }) => repo), [1, 2]);
  });

  it("leaves the ids of a repository it refuses unchecked", async () => {
    for (const refuse of ["readOnly", "uninstalled"] as const) {
      const github = world();
      github[refuse].add("acme/web");
      const answer = await plan(github, manifest(
        issue("a", "Proposal rules: R1.1"),
        issue("b", "Proposal rules: R7.1", "acme/web"),
      ));
      assert.equal(answer.state, "refused");
      assert.equal(answer.reasons!.length, 1);
      assert.match(answer.reasons![0].message, /acme\/web/);
      assert.equal(answer.notes, undefined);
      // Only the repository that can be published to is asked about.
      assert.deepEqual(github.ruleCalls, [[{ repo: 1, ids: ["R1.1"] }]]);
    }
  });

  it("checks no line of a manual Issue", async () => {
    const answer = await plan(world(), manifest({
      key: "m", repository: "acme/app", title: "Do m", assignees: ["ann"],
      manual: true, body: "## What to do\n\nx\n\n## Why a person\n\nx\n\n" +
        "## When done\n\nx",
    }));
    assert.equal(answer.state, "ready");
  });

  it("checks only the format when the Proposal cannot be read", async () => {
    const made = manifest(
      issue("a", "Proposal rules: R7.1"),
      issue("b", "Proposal rules: R7.2", "acme/web"),
    );
    const cases: Array<[(github: FakePublishGitHub) => void, RegExp]> = [
      [(github) => {
        github.projects = [];
      }, /belongs to no Nibfin project you can read/],
      [(github) => {
        github.projects[0].latest = 0;
      }, /has no Proposal yet/],
      [(github) => {
        github.proposalFailure = "PROJECT_ACCESS_UNREADABLE";
      }, /could not be read \(PROJECT_ACCESS_UNREADABLE\)/],
      [(github) => {
        github.repoIds = {};
      }, /belongs to no Nibfin project you can read/],
    ];
    for (const [change, why] of cases) {
      const github = world();
      change(github);
      const answer = await plan(github, made);
      assert.equal(answer.state, "ready");
      assert.equal(answer.notes!.length, 2);
      assert.match(answer.notes![0],
        /^Proposal rule ids of a in acme\/app were not checked: /);
      assert.match(answer.notes![0], why);
    }
    const github = world();
    github.projects = [];
    const refused = await plan(github, manifest(
      issue("a", "Proposal rules: R7.1"), issue("b", "")));
    assert.equal(refused.state, "refused");
    assert.equal(refused.notes!.length, 1);
  });

  it("passes a refused token on", async () => {
    const github = world();
    github.refusesRules = true;
    await assert.rejects(plan(github, manifest(issue("a", "Proposal rules: R1.1"))),
      { code: "USER_TOKEN_INVALID" });
  });

  it("takes no subrequest for the rule ids", async () => {
    const used: number[] = [];
    for (const line of ["R1.1", "none"]) {
      const context = toolContext(world());
      const made = manifest(issue("a", `Proposal rules: ${line}`));
      await publishPlan(context, token, { manifest: made });
      used.push(context.count.used);
    }
    assert.equal(used[0], used[1]);
  });

  it("is checked again by publish_apply", async () => {
    const github = world();
    const made = manifest(issue("a", "Proposal rules: R1.1"));
    const { hash } = await plan(github, made);
    github.rules = [];
    const answer = await publishApply(
      toolContext(github), token, { manifest: made, hash: hash! }) as Answer;
    assert.equal(answer.state, "refused");
    assert.match(messages(answer)[0], /^RULE_UNKNOWN a: /);
    assert.deepEqual(github.writes(), []);
  });
});
