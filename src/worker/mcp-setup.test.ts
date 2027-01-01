// The `setup` tool: the next setup step and the steps left in every state, what it
// could not read, and a repository named by the caller.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import "./fake-cloudflare.test.ts";
import { call, rpc } from "./fake-mcp.test.ts";
import {
  everything,
  host,
  nowNamed,
  type Obj,
  ok,
  started,
  type World,
} from "./fake-next.test.ts";
import { tools } from "./mcp-tools.ts";
import { pluginPage } from "./user-steps.ts";

const { readConfig } = await import("./config.ts");

let logMock: ReturnType<typeof mock.method>;
beforeEach(() => {
  logMock = mock.method(console, "log", () => {});
});
afterEach(() => logMock.mock.restore());

const installUrl = "https://github.com/apps/nibfin/installations/new";
/** An App that asks for nothing the installations have yet to accept. */
const accepted = ok({ slug: "nibfin", permissions: {}, events: [] });

interface Found {
  install_url: string;
  account: string;
  installed: boolean;
  repos?: string[];
  complete?: boolean;
  accept_url?: string;
  next_step: { step: string; text: string } | null;
  steps_left: Array<{ step: string; text: string }>;
  unread: Array<{ account?: string; code: string; message: string }>;
  message?: string;
  plugin: { recommended: boolean; when: string; page: string; skip: string };
}

async function session(world: World = {}) {
  return started({ slug: accepted, ...world });
}

async function answered(world: World, args: object = {}) {
  const { h, access } = await session(world);
  const answer = await rpc(h, access,
    call("tools/call", { name: "setup", arguments: args }));
  return await answer.json() as {
    result?: {
      structuredContent: Found;
      content: Array<{ text: string }>;
      isError?: boolean;
    };
    error?: { data?: { code: string } };
  };
}

async function setup(world: World = {}, args: object = {}): Promise<Found> {
  const { result } = await answered(world, args);
  assert.ok(!result!.isError, result!.content[0].text);
  return result!.structuredContent;
}

const left = (found: Found) => found.steps_left.map(({ step }) => step);
const codes = (found: Found) => found.unread.map(({ code }) => code);
const textOf = (found: Found) => found.next_step!.text;

const registered = (repos: string[] = ["ann/app"], hosts: string[] = []): Obj =>
  ({ mine: { repos, hosts } });

const many = (count: number): Array<[number, string]> =>
  Array.from({ length: count }, (_, i) => [42 + i, i === 0 ? "ann" : `o${42 + i}`]);

/** A repository list that goes on past the pages read. */
const endless = ok({
  total_count: 1000,
  repositories: Array.from({ length: 100 }, (_, id) => ({
    id, full_name: `ann/r${id}`, permissions: { push: true },
  })),
});

describe("setup: the next step in each state", () => {
  it("gives the install link to a new user, with the steps left", async () => {
    const found = await setup({ installs: [] });
    assert.equal(found.installed, false);
    assert.equal(found.install_url, installUrl);
    assert.equal(found.next_step!.step, "install");
    assert.match(textOf(found), /^Only you can take this step/);
    assert.match(textOf(found),
      /: open https:\/\/github\.com\/apps\/nibfin\/installations\/new\.$/);
    assert.doesNotMatch(textOf(found), /`org`|Claude Code/);
    assert.deepEqual(left(found), ["init", "station", "first_issue"]);
    assert.deepEqual(found.unread, []);
    assert.equal(found.message, undefined);
  });

  it("recommends the plugin, saying when it is needed and where it is", async () => {
    const { plugin } = await setup({ installs: [] });
    assert.equal(plugin.recommended, true);
    assert.equal(plugin.page, pluginPage);
    assert.match(plugin.when, /local code, create a repository, or change protected/);
    assert.match(plugin.skip, /already have it, skip/);
  });

  it("names the accounts that have the App when this one has none", async () => {
    const installs = many(13).slice(1);
    const found = await setup({ installs });
    assert.equal(found.next_step!.step, "install");
    assert.match(textOf(found), /o43, o44, .*o52\. /);
    assert.doesNotMatch(textOf(found), /o53/);
    assert.match(textOf(found), /with it as `org`\./);
    const named = await setup({ installs }, { repo: "ann/app" });
    assert.match(textOf(named), /with it as `org` and without `repo`\./);
  });

  it("gives the page to accept what waits", async () => {
    const found = await setup({
      slug: ok({ slug: "nibfin", permissions: { issues: "write" }, events: [] }),
      objects: { 42: registered([]) },
    });
    assert.equal(found.next_step!.step, "permissions");
    assert.match(textOf(found),
      /: open https:\/\/github\.com\/settings\/installations\/42\.$/);
    assert.deepEqual(left(found), ["init", "station", "first_issue"]);
  });

  it("asks only an organization to accept the Members permission", async () => {
    const slug = ok({ slug: "nibfin", permissions: { members: "read" }, events: [] });
    const personal = await setup({ slug, objects: { 42: registered([]) } });
    assert.equal(personal.next_step!.step, "init");
    assert.equal(personal.accept_url, undefined);
    assert.deepEqual(left(personal), ["station", "first_issue"]);
    const organization = await setup(
      { slug, installs: [[41, "acme"]], objects: { 41: registered([]) } },
      { org: "acme" });
    assert.equal(organization.next_step!.step, "permissions");
    assert.match(organization.accept_url!, /settings\/installations\/41$/);
  });

  it("has a user with no registered repository run init in this chat", async () => {
    const found = await setup({ objects: { 42: registered([]) } });
    assert.equal(found.next_step!.step, "init");
    assert.match(textOf(found), /^Run `init` in this chat for a repository of ann:/);
    assert.match(textOf(found), /shows its plan first/);
    assert.doesNotMatch(textOf(found), /Claude Code/);
    assert.deepEqual(left(found), ["station", "first_issue"]);
  });

  it("has init run for a named repository that is not registered", async () => {
    const found = await setup(
      { objects: { 42: registered() } }, { repo: "ann/other" });
    assert.equal(found.next_step!.step, "init");
    assert.match(textOf(found), /for ann\/other:/);
    assert.deepEqual(found.repos, ["ann/other"]);
    assert.equal(found.complete, true);
  });

  it("gives a user with no station what it needs, then the commands", async () => {
    const found = await setup({ objects: { 42: registered() } });
    assert.equal(found.next_step!.step, "station");
    const text = textOf(found);
    assert.ok(text.indexOf("stays on") < text.indexOf("gh auth login"));
    assert.match(text, /authorize the Nibfin App a second time/);
    assert.match(text, /gh nibfin station add claude/);
    assert.doesNotMatch(text, /gh nibfin init|Claude Code|could not be read/);
    assert.match(text, /`next_steps` checks whether it is online/);
    assert.deepEqual(left(found), ["first_issue"]);
    assert.doesNotMatch(found.steps_left[0].text, /Proposal/);
  });

  it("has a station elsewhere serve this account", async () => {
    const found = await setup({
      installs: [[42, "ann"], [43, "acme"]],
      objects: { 42: registered(), 43: registered([], ["box"]) },
    });
    assert.equal(found.next_step!.step, "station");
    assert.match(textOf(found), /make your station serve ann/);
    assert.doesNotMatch(textOf(found), /station add/);
  });

  it("names both cases when another installation was not read", async () => {
    const found = await setup({
      installs: [[42, "ann"], [43, "acme"]],
      objects: { 42: registered(), 43: { mine: "timeout" } },
    });
    assert.equal(found.next_step!.step, "station");
    assert.match(textOf(found), /could not be read.*\nIf you have a station:\n/);
    assert.match(textOf(found), /If you have none:\n[\s\S]*station add claude/);
    assert.deepEqual(found.unread.map(({ account }) => account), ["acme"]);
  });

  it("says when not every installation was asked", async () => {
    const installs = many(20);
    const objects = Object.fromEntries(installs.map(([id]) =>
      [id, id === 42 ? registered() : {}]));
    const found = await setup({ installs, objects });
    assert.deepEqual(codes(found), ["NOT_ASKED"]);
    assert.match(textOf(found), /If you have none:/);
  });

  it("ends with the first Issue, which needs no Proposal", async () => {
    const found = await setup({}, { repo: "github.com/ann/app" });
    assert.equal(found.next_step!.step, "first_issue");
    assert.match(textOf(found), /^Publish the first Issue in this chat/);
    assert.match(textOf(found), /can start without a Proposal/);
    assert.match(textOf(found), /can also be written later/);
    assert.match(textOf(found),
      /first is recommended for longer development, or when many Issues are planned at/);
    assert.match(textOf(found), /spec is kept elsewhere.*skip the Proposal/);
    assert.match(textOf(found), /`publish_plan`.*`publish_apply`/);
    assert.match(textOf(found), /`next_steps` checks whether it is online/);
    assert.deepEqual(found.steps_left, []);
  });

  it("reminds of the Collaborators only setting with the first Issue", async () => {
    const named = await setup({}, { repo: "github.com/ann/app" });
    assert.match(textOf(named), /\nBefore the first Issue, a reminder:.*only/);
    assert.match(textOf(named), / https:\/\/github\.com\/ann\/app\/settings\n/);
    const unnamed = await setup();
    assert.equal(unnamed.next_step!.step, "first_issue");
    assert.match(textOf(unnamed), /Creation allowed by: Collaborators only/);
    assert.doesNotMatch(textOf(unnamed), /https:\/\/github\.com/);
    for (const found of [named, unnamed]) {
      assert.deepEqual(found.steps_left, []);
      assert.deepEqual(found.unread, []);
    }
  });

  it("keeps that reminder out of every other next step", async () => {
    const found = await setup({ objects: { 42: registered() } });
    assert.equal(found.next_step!.step, "station");
    assert.doesNotMatch(JSON.stringify(found), /Collaborators only/);
    assert.deepEqual(left(found), ["first_issue"]);
  });
});

describe("setup: a named repository", () => {
  const uncovered: World = {
    covered: { 42: [] },
    objects: { 42: registered([], ["box"]) },
  };

  it("is added to the installation before init", async () => {
    for (const world of [
      uncovered,
      { ...uncovered, reads: { "ann/new": nowNamed("ann/new") } },
      { ...uncovered, objects: { 42: registered(["ann/new"], ["box"]) } },
    ]) {
      const found = await setup(world, { repo: "ann/new" });
      assert.equal(found.next_step!.step, "cover");
      assert.match(textOf(found), /add ann\/new to the Nibfin App's installation/);
      assert.ok(textOf(found).includes("settings/installations/42"));
      assert.deepEqual(found.repos, []);
    }
  });

  it("is asked about again under its current name", async () => {
    const found = await setup(
      { ...uncovered, reads: { "ann/old": nowNamed("ann/app") } },
      { repo: "ann/old" });
    assert.equal(found.next_step, null);
    assert.match(found.message!, /now names ann\/old ann\/app.*`repo` "ann\/app"/);
    assert.equal(left(found)[0], "cover");
  });

  it("is asked about under its current name when registered under the old one",
    async () => {
      const found = await setup({
        ...uncovered,
        objects: { 42: registered(["ann/old"], ["box"]) },
        reads: { "ann/old": nowNamed("ann/app") },
      }, { repo: "ann/old" });
      assert.equal(found.next_step, null);
      assert.match(found.message!, /now names ann\/old ann\/app/);
    });

  it("says when the rename lookup failed", async () => {
    const found = await setup(
      { ...uncovered, reads: { "ann/old": { status: 500 } } }, { repo: "ann/old" });
    assert.equal(found.next_step, null);
    assert.deepEqual(codes(found), ["RENAME_UNREAD"]);
    assert.match(found.message!, /could not be read/);
    assert.doesNotMatch(found.message!, /install it from/);
  });

  it("is not guessed to be uncovered when the list was not read in full", async () => {
    const unknown = await setup(
      { repositories: endless, objects: { 42: registered([]) } },
      { repo: "ann/app" });
    assert.equal(unknown.next_step, null);
    assert.deepEqual(codes(unknown), ["COVERAGE_INCOMPLETE"]);
    assert.equal(unknown.complete, false);
    // A registered repository was covered when it was registered.
    const known = await setup({ repositories: endless }, { repo: "ann/app" });
    assert.equal(known.next_step!.step, "first_issue");
  });

  it("takes its owner as the account, refusing another `org`", async () => {
    const found = await setup({}, { repo: "ann/app", org: "Ann" });
    assert.equal(found.account, "ann");
    const { result } = await answered({}, { repo: "ann/app", org: "acme" });
    assert.match(result!.content[0].text, /^INVALID_ARGUMENT: /);
  });
});

describe("setup: what was not read", () => {
  it("names a repository list that failed, and answers the rest", async () => {
    const world: World = { repositories: { status: 500 } };
    const known = await setup(world, { repo: "ann/app" });
    assert.equal(known.installed, true);
    assert.deepEqual(codes(known), ["GITHUB_UNAVAILABLE"]);
    assert.match(known.unread[0].message, /installation's repositories failed/);
    assert.deepEqual(known.repos, []);
    assert.equal(known.complete, false);
    // The registration shows that the repository was covered.
    assert.equal(known.next_step!.step, "first_issue");
    assert.equal(known.plugin.page, pluginPage);
    const unknown = await setup(
      { ...world, objects: { 42: registered([]) } }, { repo: "ann/app" });
    assert.equal(unknown.next_step, null);
    assert.deepEqual(codes(unknown), ["GITHUB_UNAVAILABLE"]);
    assert.deepEqual(left(unknown), ["cover", "init", "station", "first_issue"]);
    assert.equal(unknown.install_url, installUrl);
  });

  it("ends the call when the repository list refuses the token", async () => {
    const { result, error } = await answered(
      { repositories: { status: 401 } }, { repo: "ann/app" });
    assert.equal(result, undefined);
    assert.ok(error);
  });

  it("never tells a cut installation list as the App missing", async () => {
    const found = await setup({ installs: many(300) }, { org: "acme" });
    assert.equal(found.next_step, null);
    assert.deepEqual(codes(found), ["INSTALLATIONS_CUT"]);
    assert.match(found.message!,
      /install it from https:\/\/github\.com\/apps\/nibfin\/installations\/new \.$/);
    assert.deepEqual(left(found), ["install", "init", "station", "first_issue"]);
  });

  it("gives no next step when this installation's registrations are unread",
    async () => {
      for (const mine of ["timeout", "failed"] as const) {
        const found = await setup({ objects: { 42: { mine } } });
        assert.equal(found.installed, true);
        assert.equal(found.next_step, null);
        assert.equal(found.unread[0].account, "ann");
        assert.deepEqual(left(found), ["init", "station", "first_issue"]);
        assert.match(found.message!, /Call `setup` again later\.$/);
      }
    });

  it("ends the call on a used-up quota", async () => {
    const { error } = await answered({ objects: { 42: { mine: "quota" } } });
    assert.equal(error!.data!.code, "CLOUDFLARE_QUOTA_EXCEEDED");
  });

  it("refuses when a basic read fails or does not fit", async () => {
    const failed = await answered({ slug: { status: 500 } });
    assert.match(failed.result!.content[0].text, /^GITHUB_UNAVAILABLE: /);
    const { h } = await session();
    const context = {
      deps: h.deps,
      env: h.env as never,
      app: readConfig(h.env),
      origin: "https://w.example",
      count: { used: 50 },
      userId: 100,
    };
    const tool = tools.find(({ definition }) => definition.name === "setup")!;
    await assert.rejects(tool.run(context, "ghu_token", {}), { code: "TRY_AGAIN" });
  });

  it("stays read-only and cites no rule id", async () => {
    const tool = tools.find(({ definition }) => definition.name === "setup")!;
    assert.equal(tool.definition.annotations.readOnlyHint, true);
    const found = await setup({ objects: { 42: { ...everything(), mine: "failed" } } });
    const offline = await setup({ objects: { 42: { hosts: [host(false)] } } });
    assert.doesNotMatch(
      JSON.stringify([found, offline, tool.definition]), /\bR\d+\.\d+\b/);
  });
});
