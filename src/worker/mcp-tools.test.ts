// The MCP tools for setup and station management, run through the MCP endpoint against
// installation objects that are the Worker's own service over fakes.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import "./fake-cloudflare.test.ts";
import {
  call,
  harness,
  type Harness,
  rpc,
  signedIn,
  tokenPath,
} from "./fake-mcp.test.ts";
import { tools } from "./mcp-tools.ts";
import { fakeWorker, type Reply } from "./fake-worker.test.ts";

const { route } = await import("./routes.ts");
const { checkIn, listHosts } = await import("./hosts.ts");
const { failure } = await import("./http.ts");

let logMock: ReturnType<typeof mock.method>;
beforeEach(() => {
  logMock = mock.method(console, "log", () => {});
});
afterEach(() => logMock.mock.restore());

const quotaText = "Exceeded allowed rows read in Durable Objects free tier.";
const ann = { id: 100, login: "ann" };
const bo = { id: 101, login: "bo" };
const personal = { login: "ann", type: "User" };

const installationsOf = (...ids: number[]): Reply => ({
  status: 200,
  body: {
    total_count: ids.length,
    installations: ids.map((id) => ({
      id,
      account: id === 42 ? personal : { login: `o${id}`, type: "x" },
      permissions: { issues: "read" },
      events: [],
      html_url: `https://github.com/settings/installations/${id}`,
      repository_selection: "all",
    })),
  },
});

const app = (extra: object = { slug: "nibfin-test" }): Reply => ({
  status: 200,
  body: { permissions: { issues: "write" }, events: [], ...extra },
});

/** The object of an installation, whose GitHub knows the signed-in user as `user`. */
function installationObject(user = ann, routes: Record<string, Reply | Reply[]> = {}) {
  const fake = fakeWorker({
    routes: { "GET /user": { status: 200, body: user }, ...routes },
  });
  const asked: string[] = [];
  const object = async (request: Request) => {
    asked.push(`${request.method} ${new URL(request.url).pathname}`);
    try {
      return await route(fake.service, request);
    } catch (error) {
      return failure(error);
    }
  };
  const add = (owner: typeof ann, name: string) =>
    checkIn(fake.storage, owner, name, 0);
  const names = async () => (await listHosts(fake.storage)).map((host) => host.id);
  return { ...fake, object, asked, add, names };
}

interface ToolResult {
  content: Array<{ text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

async function tool(h: Harness, access: string, name: string, args?: unknown) {
  const answer = await rpc(h, access,
    call("tools/call", { name, arguments: args }));
  const message = await answer.json() as {
    result: ToolResult;
    error?: { code: number; message: string; data?: { code: string } };
  };
  return { status: answer.status, ...message };
}

async function run(h: Harness, access: string, name: string, args?: unknown) {
  const { result } = await tool(h, access, name, args);
  assert.ok(!result.isError, result.content[0].text);
  assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
  return result.structuredContent!;
}

async function refusal(h: Harness, access: string, name: string, args?: unknown) {
  const { result } = await tool(h, access, name, args);
  assert.equal(result.isError, true);
  return result.content[0].text;
}

async function started(
  routes: Record<string, Reply | Reply[]> = {},
  objects: Parameters<typeof harness>[1] = {},
) {
  const h = harness(
    { "GET /user/installations": installationsOf(42), "GET /app": app(), ...routes },
    objects);
  const { access } = await signedIn(h);
  return { h, access };
}

const asks = (h: Harness, path: string) =>
  h.deps.calls.filter((made) => made.url === path).length;

describe("MCP tool arguments", () => {
  it("are held to the tool's schema, naming what is wrong", async () => {
    const { h, access } = await started();
    for (const [name, args, named] of [
      ["whoami", { org: "a" }, "org"],
      ["setup", { org: "" }, "org"],
      ["setup", { org: 1 }, "org"],
      ["setup", "text", "arguments"],
      ["setup", [], "arguments"],
      ["stations", { toString: "x" }, "toString"],
      ["station_code", { yes: "true" }, "yes"],
      ["station_revoke", {}, "host"],
      ["station_revoke", { host: "box" }, "host"],
      ["station_revoke", { host: "100:" }, "host"],
    ] as const) {
      const { error } = await tool(h, access, name, args);
      assert.deepEqual(error, { code: -32602, message: `Invalid argument: ${named}` });
    }
  });
});

describe("the setup tool", () => {
  it("gives the App's own install link when it is not installed", async () => {
    const { h, access } = await started();
    const { install_url, account, installed } =
      await run(h, access, "setup", { org: "Acme" });
    assert.deepEqual({ install_url, account, installed }, {
      install_url: "https://github.com/apps/nibfin-test/installations/new",
      account: "Acme",
      installed: false,
    });
    assert.equal(asks(h, "/app"), 1);
  });

  it("reports the user's own installation and what it must accept", async () => {
    const { h, access } = await started({}, { 42: installationObject().object });
    const state = await run(h, access, "setup");
    assert.equal(state.installed, true);
    assert.deepEqual(state.installation,
      { id: 42, account: personal, repository_selection: "all" });
    assert.deepEqual(state.pending, { permissions: { issues: "write" }, events: [] });
    assert.equal(state.accept_url, "https://github.com/settings/installations/42");
  });

  it("fails without the App's slug", async () => {
    const { h, access } = await started({ "GET /app": app({}) });
    assert.match(await refusal(h, access, "setup"), /^GITHUB_UNAVAILABLE: /);
  });
});

describe("the stations tool", () => {
  it("lists an admin every station and where the user's own serve", async () => {
    const shown = installationObject();
    await shown.add(ann, "box");
    await shown.add(bo, "box");
    const same = installationObject();
    await same.add(ann, "box");
    await same.add(bo, "box");
    const other = installationObject();
    await other.add(ann, "elsewhere");
    const { h, access } = await started(
      { "GET /user/installations": installationsOf(44, 42, 43) },
      { 42: shown.object, 43: same.object, 44: other.object });
    const found = await run(h, access, "stations", { org: "ANN" });
    assert.deepEqual(found.installation, { id: 42, account: personal });
    assert.equal(found.complete, true);
    const hosts = found.hosts as Array<{ user_id: number; serves: object[] }>;
    assert.deepEqual(hosts.map((host) => [host.user_id, host.serves]), [
      [100, [{ id: 42, account: "ann" }, { id: 43, account: "o43" }]],
      [101, [{ id: 42, account: "ann" }]],
    ]);
    assert.deepEqual(shown.asked, ["GET /installations/42/hosts"]);
    assert.deepEqual(same.asked, ["GET /installations/43/mine"]);
  });

  it("lists a member only their own stations", async () => {
    const shown = installationObject(bo);
    await shown.add(ann, "box");
    await shown.add(bo, "laptop");
    const { h, access } = await started(
      { "GET /user": { status: 200, body: bo } }, { 42: shown.object });
    const found = await run(h, access, "stations", { org: "ann" });
    assert.deepEqual((found.hosts as Array<{ name: string }>).map((host) => host.name),
      ["laptop"]);
  });

  it("leaves out the local init for a user who registered a repository", async () => {
    const object = (request: Request) => Promise.resolve(Response.json(
      request.url.endsWith("/mine")
        ? { repos: ["ann/app"], hosts: [] }
        : { hosts: [] }));
    const { h, access } = await started({}, { 42: object });
    const text = ((await run(h, access, "stations")).next as string[]).join("\n");
    assert.match(text, /station add claude/);
    assert.doesNotMatch(text, /gh nibfin init/);
  });

  it("tells a quota used up by the registration read", async () => {
    const object = (request: Request) => Promise.resolve(
      request.url.endsWith("/mine")
        ? failure(new Error(quotaText))
        : Response.json({ hosts: [] }));
    const { h, access } = await started({}, { 42: object });
    const { error } = await tool(h, access, "stations");
    assert.equal(error!.data!.code, "CLOUDFLARE_QUOTA_EXCEEDED");
  });

  it("gives the first station steps to a user with no station anywhere", async () => {
    const shown = installationObject();
    await shown.add(bo, "box");
    const other = installationObject();
    const { h, access } = await started(
      { "GET /user/installations": installationsOf(42, 43) },
      { 42: shown.object, 43: other.object });
    const found = await run(h, access, "stations");
    const next = (found.next as string[]).join("\n");
    assert.ok(next.indexOf("https://cli.github.com") < next.indexOf("gh auth login"));
    assert.ok(next.includes("gh nibfin station add claude"));
    assert.ok(next.includes("gh nibfin init"));
    assert.doesNotMatch(next, /template|nibfin-station/i);
  });

  it("gives first station steps to an admin who sees only others' stations", async () => {
    const shown = installationObject();
    await shown.add(bo, "box");
    await shown.add(bo, "laptop");
    const { h, access } = await started({}, { 42: shown.object });
    const found = await run(h, access, "stations");
    const hosts = found.hosts as Array<{ user_id: number }>;
    assert.ok(hosts.length > 0);
    assert.ok(hosts.every((host) => host.user_id !== ann.id));
    assert.equal(found.complete, true);
    const text = (found.next as string[]).join("\n");
    assert.ok(text.includes("gh nibfin station add claude"));
  });

  it("gives no first station steps to a user who has a station", async () => {
    const own = installationObject();
    await own.add(ann, "box");
    const { h, access } = await started({}, { 42: own.object });
    assert.equal((await run(h, access, "stations")).next, undefined);
    const shown = installationObject();
    const other = installationObject();
    await other.add(ann, "elsewhere");
    const both = await started(
      { "GET /user/installations": installationsOf(42, 43) },
      { 42: shown.object, 43: other.object });
    assert.equal((await run(both.h, both.access, "stations")).next, undefined);
  });

  it("gives no first station steps when it asked only some installations", async () => {
    const ids = Array.from({ length: 20 }, (_, index) => 42 + index);
    const { h, access } = await started(
      { "GET /user/installations": installationsOf(...ids) },
      Object.fromEntries(ids.map((id) => [id, installationObject().object])));
    assert.equal((await run(h, access, "stations")).next, undefined);
  });

  it("says when it asked only some of the installations", async () => {
    const ids = Array.from({ length: 20 }, (_, index) => 42 + index);
    const shown = installationObject();
    const rest = installationObject();
    const { h, access } = await started(
      { "GET /user/installations": installationsOf(...ids) },
      Object.fromEntries(
        ids.map((id) => [id, id === 42 ? shown.object : rest.object])));
    assert.equal((await run(h, access, "stations")).complete, false);
    assert.equal(rest.asked.length, 14);
  });

  it("tells a used up quota of an installation object with its reset time", async () => {
    const spent = () => Promise.resolve(failure(new Error(quotaText)));
    for (const [first, second] of [
      [spent, spent], [installationObject().object, spent],
    ]) {
      const { h, access } = await started(
        { "GET /user/installations": installationsOf(42, 43) },
        { 42: first, 43: second });
      const { status, error } = await tool(h, access, "stations");
      assert.equal(status, 200);
      assert.equal(error!.data!.code, "CLOUDFLARE_QUOTA_EXCEEDED");
      assert.match(error!.message, /starts anew at/);
    }
  });

  it("fails when another installation cannot be read", async () => {
    const lost = () => Promise.resolve(failure(new Error("lost")));
    const { h, access } = await started(
      { "GET /user/installations": installationsOf(42, 43) },
      { 42: installationObject().object, 43: lost });
    assert.match(await refusal(h, access, "stations"), /^WORKER_FAILED: /);
  });

  it("points to setup for an account without the App", async () => {
    const { h, access } = await started();
    for (const name of ["stations", "station_code"]) {
      assert.match(await refusal(h, access, name, { org: "acme" }),
        /^NOT_INSTALLED: .*`setup`/);
    }
  });
});

describe("the station_code tool", () => {
  it("says the code registers a verification-only station", () => {
    const text = tools.find((t) => t.definition.name === "station_code")!
      .definition.description;
    assert.match(text, /verification/);
    assert.match(text, /gh nibfin station add/);
  });

  it("creates a code only once the user has confirmed", async () => {
    const shown = installationObject();
    const { h, access } = await started({}, { 42: shown.object });
    const preview = await run(h, access, "station_code");
    assert.match(preview.preview as string, /for ann\. Within one hour/);
    assert.deepEqual(shown.asked, []);
    const made = await run(h, access, "station_code", { yes: true });
    assert.match(made.code as string, /^nibfinreg_/);
    assert.ok(made.expires_at);
    assert.deepEqual(shown.asked, ["POST /installations/42/hosts/codes"]);
  });

  it("previews and names the repositories of a limited station", async () => {
    const shown = installationObject();
    const { h, access } = await started({}, { 42: shown.object });
    const repos = ["acme/a", "acme/b"];
    const preview = await run(h, access, "station_code", { repos });
    assert.match(preview.preview as string, /limited to these .*: acme\/a, acme\/b\./);
    assert.deepEqual(shown.asked, []);
    // The request reaches the installation, which knows no such registration.
    const text = await refusal(h, access, "station_code", { repos, yes: true });
    assert.match(text, /^REPO_NOT_REGISTERED: /);
  });

  it("is refused to someone who is no admin", async () => {
    const { h, access } = await started({}, { 42: installationObject(bo).object });
    const text = await refusal(h, access, "station_code", { yes: true });
    assert.match(text, /^NOT_ADMIN: /);
  });

  it("refreshes a GitHub token the object refuses and runs again", async () => {
    const refused = { status: 401 };
    const shown = installationObject(ann, {
      "GET /user": [refused, refused, refused, refused, { status: 200, body: ann }],
    });
    const { h, access } = await started({}, { 42: shown.object });
    const made = await run(h, access, "station_code", { yes: true });
    assert.match(made.code as string, /^nibfinreg_/);
    assert.equal(asks(h, "/login/oauth/access_token"), 2);
    assert.equal(shown.asked.length, 2);
  });

  it("signs out when the refreshed token is refused too", async () => {
    const shown = installationObject(ann, { "GET /user": { status: 401 } });
    const { h, access } = await started({}, { 42: shown.object });
    const answer = await rpc(h, access, call("tools/call",
      { name: "station_code", arguments: { yes: true } }));
    assert.equal(answer.status, 401);
    assert.equal(h.grantsOf(), 0);
    assert.ok(h.deps.calls.some((made) => `POST ${made.url}` === tokenPath));
  });
});

describe("the station_revoke tool", () => {
  it("previews, then revokes and reads the list back", async () => {
    const shown = installationObject();
    await shown.add(bo, "box");
    const { h, access } = await started({}, { 42: shown.object });
    const preview = await run(h, access, "station_revoke", { host: "101:box" });
    assert.equal((preview.host as { login: string }).login, "bo");
    assert.match(preview.preview as string, /back into the queue/);
    assert.deepEqual(await shown.names(), ["101:box"]);
    shown.asked.length = 0;
    assert.deepEqual(
      await run(h, access, "station_revoke", { host: "101:box", yes: true }),
      { state: "revoked", host: "101:box", still_listed: false });
    assert.deepEqual(await shown.names(), []);
    assert.deepEqual(shown.asked, [
      "DELETE /installations/42/hosts/101/box", "GET /installations/42/hosts",
    ]);
    for (const yes of [false, true]) {
      assert.match(await refusal(h, access, "station_revoke", { host: "101:box", yes }),
        /^HOST_NOT_FOUND: /);
    }
  });

  it("keeps a member from someone else's station", async () => {
    const shown = installationObject(bo);
    await shown.add(ann, "box");
    const { h, access } = await started(
      { "GET /user": { status: 200, body: bo } }, { 42: shown.object });
    const args = { host: "100:box", org: "ann" };
    assert.match(await refusal(h, access, "station_revoke", args), /^HOST_NOT_FOUND: /);
    assert.match(await refusal(h, access, "station_revoke", { ...args, yes: true }),
      /^NOT_ADMIN: /);
    assert.deepEqual(await shown.names(), ["100:box"]);
  });

  it("does not claim a revoke the list does not show", async () => {
    const hosts = [{ user_id: 100, name: "box" }];
    const stuck = (request: Request) => Promise.resolve(new Response(
      JSON.stringify(request.method === "GET" ? { hosts } : { state: "revoked" })));
    const { h, access } = await started({}, { 42: stuck });
    assert.match(
      await refusal(h, access, "station_revoke", { host: "100:box", yes: true }),
      /^REVOKE_NOT_CONFIRMED: /);
  });
});
