// The MCP endpoint and its sign-in, driven through the Worker's routes and the grant
// objects' own code. Cloudflare, GitHub and the clients' metadata documents are fakes;
// no real sign-in is made.
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import "./fake-cloudflare.test.ts";
import { readFileSync } from "node:fs";
import { optionsRecordBody, options } from "../stages/fake-choice.test.ts";
import {
  formatOptions,
  formatRepairRecord,
  pendingDigest,
} from "../stages/repair-record.ts";
import { parseRecordText } from "./exclusion-text.ts";
import { FakeGitHub } from "./fake-exclusion.test.ts";
import {
  origin,
  callbackUri,
  sha,
  grantKey,
  hour,
  tokenPath,
  githubTokens,
  user,
  account,
  form,
  body,
  authorizePath,
  callbackPath,
  exchange,
  refresh,
  rpc,
  call,
  whoami,
  harness,
  registered,
  consented,
  codeFor,
  signedIn,
  type Harness,
} from "./fake-mcp.test.ts";
import {
  appKey,
  fakeDeps,
  FakeResponsePair,
  FakeState,
  type Reply,
} from "./fake-worker.test.ts";

const { default: worker, NibfinQueue } = await import("./index.ts");
const { isMcpPath } = await import("./mcp.ts");
const { userTokens } = await import("./github-user.ts");
const { seal, open, macMatches } = await import("./mcp-crypto.ts");
const { clientOf, redirectAllowed } = await import("./oauth-client.ts");

let logs: string[] = [];
let logMock: ReturnType<typeof mock.method>;
beforeEach(() => {
  logs = [];
  logMock = mock.method(console, "log", (line: string) => {
    logs.push(line);
  });
});
afterEach(() => logMock.mock.restore());

describe("MCP settings and discovery", () => {
  it("fails only the MCP routes without their secrets", async () => {
    const { env } = harness();
    for (const [name, value] of [
      ["NIBFIN_APP_CLIENT_SECRET", undefined],
      ["NIBFIN_MCP_GRANT_KEY", " "],
      ["NIBFIN_MCP_GRANT_KEY", "short"],
    ] as const) {
      const without = { ...env, [name]: value };
      for (const path of ["/mcp", "/.well-known/oauth-authorization-server"]) {
        const answer = await worker.fetch(new Request(`${origin}${path}`), without);
        assert.equal(answer.status, 500);
        const { code, message } = await body(answer);
        assert.equal(code, "WORKER_CONFIG_MISSING");
        assert.ok((message as string).startsWith(name));
      }
      const live = await worker.fetch(new Request(`${origin}/live`), without);
      assert.equal(live.status, 200);
    }
  });

  it("answers the discovery documents from the request's origin", async () => {
    const h = harness();
    for (const path of ["", "/mcp"]) {
      const found = await body(
        await h.send(`/.well-known/oauth-protected-resource${path}`));
      assert.deepEqual(found.authorization_servers, [origin]);
      assert.equal(found.resource, `${origin}/mcp`);
    }
    const server = await body(await h.send("/.well-known/oauth-authorization-server"));
    assert.equal(server.issuer, origin);
    assert.equal(server.token_endpoint, `${origin}/oauth/token`);
    assert.deepEqual(server.scopes_supported, ["offline_access"]);
    assert.deepEqual(server.code_challenge_methods_supported, ["S256"]);
    assert.equal(server.client_id_metadata_document_supported, true);
    const posted = await h.send("/oauth/authorize", { method: "PUT" });
    assert.equal(posted.status, 405);
    assert.ok(isMcpPath("/mcp") && isMcpPath("/oauth/token"));
    assert.equal(isMcpPath("/mcp/grants"), false);
  });
});

describe("MCP sign-in", () => {
  it("goes from registration to whoami, stores no token, and signs out", async () => {
    const h = harness();
    const clientId = await registered(h);
    const flow = await consented(h, clientId);
    assert.ok(flow.html.includes("&lt;Claude&gt;"));
    assert.ok(flow.html.includes("<strong>claude.ai</strong>"));
    assert.ok(!flow.html.includes("Warning"));
    const policy = flow.page.headers.get("content-security-policy")!;
    assert.ok(policy.includes("frame-ancestors 'none'"));
    assert.ok(policy.includes("form-action 'self' https://github.com https://claude.ai"));
    assert.equal(flow.page.headers.get("x-frame-options"), "DENY");
    assert.equal(h.stored(), "[]");
    assert.equal(flow.github.origin + flow.github.pathname,
      "https://github.com/login/oauth/authorize");
    assert.equal(flow.github.searchParams.get("redirect_uri"),
      `${origin}/oauth/callback`);
    assert.equal(flow.github.searchParams.get("code_challenge_method"), "S256");
    assert.ok(flow.cookie.startsWith("__Host-nibfin-oauth="));

    const back = await h.send(callbackPath(flow.state),
      { headers: { cookie: `other=1; ${flow.cookie}` } });
    const location = new URL(back.headers.get("location")!);
    assert.equal(location.origin + location.pathname, callbackUri);
    assert.equal(location.searchParams.get("state"), "client-state");
    assert.equal(location.searchParams.get("iss"), origin);
    assert.ok(back.headers.get("set-cookie")!.includes("Max-Age=0"));
    const sent = h.deps.calls.find((c) => c.url === "/login/oauth/access_token")!;
    const exchanged = sent.body as Record<string, string>;
    assert.equal(exchanged.client_secret, "CLIENT-SECRET-VALUE");
    assert.equal(
      sha(exchanged.code_verifier).toString("base64url"),
      flow.github.searchParams.get("code_challenge"));

    const code = location.searchParams.get("code")!;
    const answer = await exchange(h, clientId, code, { resource: `${origin}/mcp` });
    assert.equal(answer.headers.get("cache-control"), "no-store");
    const tokens = await body(answer);
    assert.deepEqual([tokens.token_type, tokens.expires_in, tokens.scope],
      ["Bearer", 3600, "offline_access"]);
    const access = tokens.access_token as string;
    // A code works once.
    assert.equal((await body(await exchange(h, clientId, code))).error, "invalid_grant");

    const init = await body(await rpc(h, access,
      call("initialize", { protocolVersion: "2025-06-18" })));
    assert.equal((init.result as { protocolVersion: string }).protocolVersion,
      "2025-06-18");
    const newer = await body(await rpc(h, access, call("initialize")));
    assert.equal((newer.result as { protocolVersion: string }).protocolVersion,
      "2025-11-25");
    assert.deepEqual((await body(await rpc(h, access, call("ping")))).result, {});
    const list = await body(await rpc(h, access, call("tools/list"),
      { "mcp-protocol-version": "2025-11-25", origin }));
    assert.deepEqual(
      (list.result as { tools: Array<{ name: string }> }).tools.map((t) => t.name),
      ["whoami", "setup", "stations", "station_code", "station_revoke", "init",
        "exclusion", "publish_plan", "publish_apply",
        "projects", "project_create", "project_rename", "project_attach",
        "project_detach", "proposal_read", "proposal_search", "proposal_edit",
        "proposal_versions", "proposal_diff", "proposal_export", "import_proposal",
        "scope_guide", "repo_tree", "repo_read", "code_search", "issue_search",
        "docs_search", "docs_read", "usage_summary", "issue_usage",
        "view_person", "view_repo", "view_hosts", "view_delivered", "card_text",
        "quality_guide", "issue_read", "quality_metrics",
        "host_upgrade", "host_jobs", "host_remove_provider", "host_serve_installation",
        "host_command", "request", "answer", "pause", "resume", "next_steps"]);
    const who = await body(await rpc(h, access, whoami));
    const found = who.result as { structuredContent: object; content: object[] };
    assert.deepEqual(found.structuredContent, {
      login: "ann",
      installations: [{ id: 42, account: { login: "ann", type: "User" } }],
    });
    assert.equal(found.content.length, 1);

    const secrets = [code, access, tokens.refresh_token as string, "ghu_secret",
      "ghr_secret", "CLIENT-SECRET-VALUE", grantKey];
    for (const secret of secrets) {
      assert.ok(!h.stored().includes(secret), "stored");
      assert.ok(!logs.join().includes(secret), "logged");
    }

    const signOut = await h.send("/oauth/revoke",
      form({ token: tokens.refresh_token as string }));
    assert.equal(signOut.status, 200);
    assert.equal(h.grantsOf(), 0);
    assert.equal((await rpc(h, access, whoami)).status, 401);
    const gone = await refresh(h, clientId, tokens.refresh_token as string);
    assert.deepEqual([gone.status, (await body(gone)).error], [400, "invalid_grant"]);
  });

  it("rotates refresh tokens and lets an access token expire", async () => {
    const h = harness();
    const first = await signedIn(h);
    h.deps.clock.now += hour;
    assert.equal((await rpc(h, first.access, whoami)).status, 401);
    for (const [clientId, extra] of [
      ["other", {}], [first.clientId, { resource: "https://x.example/mcp" }],
    ] as const) {
      const refused = await refresh(h, clientId, first.refresh, extra);
      assert.equal(refused.status, 400);
    }
    const second = await body(await refresh(h, first.clientId, first.refresh));
    assert.equal((await rpc(h, second.access_token as string, call("ping"))).status, 200);
    assert.equal((await refresh(h, first.clientId, first.refresh)).status, 400);
    const unknown = first.refresh.replace(/\.[\w-]{22}\./, `.${"A".repeat(22)}.`);
    assert.equal((await refresh(h, first.clientId, unknown)).status, 400);
    // The access token alone signs out too; unknown tokens are answered alike.
    for (const token of [first.access, "ghu_x", second.access_token as string]) {
      const answer = await h.send("/oauth/revoke", form({ token }));
      assert.equal(answer.status, 200);
    }
    assert.equal(h.grantsOf(), 0);
    const again = await h.send("/oauth/revoke", form({ token: first.access }));
    assert.equal(again.status, 200);
  });

  it("takes a metadata document client with any loopback port", async () => {
    const id = "https://claude.example/oauth/client.json";
    const document = {
      client_id: id,
      client_name: "Claude Code",
      redirect_uris: ["http://localhost/callback"],
    };
    const h = harness({ "GET /oauth/client.json": { status: 200, body: document } });
    const redirect = "http://localhost:51234/callback";
    const flow = await consented(h, id, redirect);
    assert.ok(flow.html.includes("Warning"));
    const code = await codeFor(h, id, redirect);
    const answer = await exchange(h, id, code, { redirect_uri: redirect });
    assert.equal(answer.status, 200);
    const six = harness();
    const v6 = "http://[::1]:7/cb";
    const clientId = await registered(six, v6);
    const page = await six.send(authorizePath(
      { client_id: clientId, redirect_uri: v6 }));
    assert.ok(page.headers.get("content-security-policy")!.endsWith(" http:"));
  });

  it("refuses bad authorization requests", async () => {
    const h = harness();
    const clientId = await registered(h);
    for (const fields of [
      { client_id: "nbf_client.e30.bad" },
      { client_id: "nbf_client.e30" },
      { client_id: clientId, redirect_uri: "https://evil.example/cb" },
      { client_id: "plain" },
    ] as Array<Record<string, string>>) {
      const answer = await h.send(authorizePath(fields));
      assert.equal(answer.status, 400);
      assert.equal(answer.headers.get("location"), null);
    }
    assert.equal((await h.send("/oauth/authorize")).status, 400);
    for (const [fields, error] of [
      [{ response_type: "token" }, "unsupported_response_type"],
      [{ code_challenge: "" }, "invalid_request"],
      [{ code_challenge_method: "plain" }, "invalid_request"],
      [{ resource: "https://x.example/mcp" }, "invalid_target"],
    ] as const) {
      const answer = await h.send(authorizePath({ client_id: clientId, ...fields }));
      const location = new URL(answer.headers.get("location")!);
      assert.equal(location.searchParams.get("error"), error);
      assert.equal(location.searchParams.get("state"), "client-state");
    }
    const bare = await h.send(`/oauth/authorize?${new URLSearchParams(
      { client_id: clientId, redirect_uri: callbackUri }).toString()}`);
    assert.equal(
      new URL(bare.headers.get("location")!).searchParams.has("state"), false);
  });

  it("refuses a cross-site, changed or late consent form", async () => {
    const h = harness();
    const clientId = await registered(h);
    const { sealed } = await consented(h, clientId);
    for (const headers of [
      {}, { "sec-fetch-site": "cross-site", origin: "https://evil.example" },
    ] as Array<Record<string, string>>) {
      const answer = await h.send(
        "/oauth/authorize", form({ request: sealed }, headers));
      assert.equal(answer.status, 403);
      assert.equal(answer.headers.get("set-cookie"), null);
    }
    for (const fields of [{ request: "AAAA" }, {} as Record<string, string>]) {
      const answer = await h.send("/oauth/authorize", form(fields, { origin }));
      assert.equal(answer.status, 400);
    }
    h.deps.clock.now += 10 * 60_000;
    const late = await h.send("/oauth/authorize", form({ request: sealed }, { origin }));
    assert.equal(late.status, 400);
    const large = await h.send(
      "/oauth/authorize", form({ request: "a".repeat(40_000) }, { origin }));
    assert.equal(large.status, 400);
  });

  it("issues no code at a callback it cannot trust", async () => {
    const h = harness();
    const clientId = await registered(h);
    const { state, cookie, sealed } = await consented(h, clientId);
    for (const [path, headers] of [
      [callbackPath(state), {}],
      [callbackPath(state), { cookie: "__Host-nibfin-oauth=other" }],
      [callbackPath(sealed), { cookie }],
      ["/oauth/callback", { cookie }],
    ] as const) {
      const answer = await h.send(path, { headers });
      assert.equal(answer.status, 400);
      assert.equal(answer.headers.get("location"), null);
    }
    const denied = await h.send(
      callbackPath(state, "error=access_denied"), { headers: { cookie } });
    const location = new URL(denied.headers.get("location")!);
    assert.equal(location.searchParams.get("error"), "access_denied");
    h.deps.clock.now += 10 * 60_000;
    const late = await h.send(callbackPath(state), { headers: { cookie } });
    assert.equal(late.status, 400);
    assert.equal(h.deps.calls.length, 0);
    assert.equal(h.stored(), "[]");
  });

  it("shows an error page when GitHub issues no token", async () => {
    const h = harness({ [tokenPath]: { status: 200, body: { error: "bad_code" } } });
    const { state, cookie } = await consented(h, await registered(h));
    const answer = await h.send(callbackPath(state, ""), { headers: { cookie } });
    assert.equal(answer.status, 502);
    assert.ok((await answer.text()).includes("GitHub issued no user token"));
    assert.deepEqual(h.deps.waits, [1, 4, 9]);
  });

  it("refuses wrong token requests", async () => {
    const h = harness();
    const clientId = await registered(h);
    const code = await codeFor(h, clientId);
    for (const extra of [
      { code_verifier: "w".repeat(43) },
      { client_id: "other" },
      { redirect_uri: "https://claude.ai/other" },
      { code: "nbf_code.nonsense" },
      { code: code.replace(/.{5}$/, "AAAAA") },
      { code: code.replace(/\.[\w-]{22}\./, `.${"A".repeat(22)}.`) },
    ]) {
      const answer = await exchange(h, clientId, code, extra);
      assert.equal((await body(answer)).error, "invalid_grant");
    }
    const target = await exchange(h, clientId, code, { resource: "x" });
    assert.equal((await body(target)).error, "invalid_target");
    for (const [fields, error] of [
      [{ grant_type: "password" }, "unsupported_grant_type"],
      [{ grant_type: "authorization_code", code }, "invalid_request"],
      [{ grant_type: "refresh_token", client_id: clientId }, "invalid_request"],
    ] as Array<[Record<string, string>, string]>) {
      const answer = await h.send("/oauth/token", form(fields));
      assert.equal((await body(answer)).error, error);
    }
    const missing = await h.send("/oauth/revoke", form({}));
    assert.equal((await body(missing)).error, "invalid_request");
    h.deps.clock.now += 10 * 60_000;
    assert.equal((await exchange(h, clientId, code)).status, 400);
  });

  it("sweeps grants whose code expired or whose life ended", async () => {
    const h = harness();
    await signedIn(h);
    const clientId = await registered(h);
    await codeFor(h, clientId);
    assert.equal(h.grantsOf(), 2);
    h.deps.clock.now += 10 * 60_000;
    await codeFor(h, clientId);
    assert.equal(h.grantsOf(), 2);
    h.deps.clock.now += 15_897_600_000;
    await codeFor(h, clientId);
    assert.equal(h.grantsOf(), 1);
  });
});

describe("the grant's GitHub token", () => {
  const refreshes = (h: Harness) => h.deps.calls.filter((c) =>
    (c.body as { grant_type?: string } | undefined)?.grant_type === "refresh_token");

  /** An access token that is still good when the GitHub token is about to end. */
  async function aged(h: Harness) {
    const tokens = await signedIn(h);
    h.deps.clock.now += 8 * hour - 6 * 60_000;
    const next = await body(await refresh(h, tokens.clientId, tokens.refresh));
    h.deps.clock.now += 2 * 60_000;
    return { clientId: tokens.clientId, access: next.access_token as string };
  }

  it("is refreshed once for concurrent calls", async () => {
    const h = harness();
    const { access } = await aged(h);
    const answers = await Promise.all(
      [rpc(h, access, call("ping")), rpc(h, access, call("ping"))]);
    assert.deepEqual(answers.map((a) => a.status), [200, 200]);
    assert.equal(refreshes(h).length, 1);
    await rpc(h, access, whoami);
    assert.equal(h.deps.calls.at(-1)!.auth, "Bearer ghu_secret2");
  });

  it("deletes the grant when the refresh fails", async () => {
    for (const failed of [
      { status: 200, body: { error: "bad_refresh_token" } },
      { status: 500 },
      "network",
    ] as Reply[]) {
      const h = harness({ [tokenPath]: [githubTokens(1), failed] });
      const { access } = await aged(h);
      assert.equal((await rpc(h, access, whoami)).status, 401);
      assert.equal(h.grantsOf(), 0);
    }
  });

  it("is dropped once refused when GitHub gave no refresh token", async () => {
    const bare: Reply = { status: 200, body: { access_token: "ghu_forever" } };
    const h = harness({ [tokenPath]: bare, "GET /user": [user, { status: 401 }] });
    const { access } = await signedIn(h);
    const answer = await rpc(h, access, whoami);
    assert.equal(answer.status, 401);
    assert.equal(h.grantsOf(), 0);
  });

  it("is refreshed once GitHub refuses it", async () => {
    const refused: Reply = { status: 401 };
    const h = harness(
      { "GET /user": [user, refused, refused, refused, refused, user] });
    const { access } = await signedIn(h);
    const who = await body(await rpc(h, access, whoami));
    assert.ok((who.result as { structuredContent: object }).structuredContent);
    assert.equal(refreshes(h).length, 1);
  });

  it("signs out when GitHub refuses the refreshed one too", async () => {
    const h = harness({ "GET /user": [user, { status: 401 }] });
    const { access } = await signedIn(h);
    assert.equal((await rpc(h, access, whoami)).status, 401);
    assert.equal(h.grantsOf(), 0);
  });

  it("reports other GitHub failures as a failed tool", async () => {
    const h = harness({ "GET /user": [user, { status: 500 }] });
    const { access } = await signedIn(h);
    const answer = await body(await rpc(h, access, whoami));
    const found = answer.result as { isError: boolean; content: Array<{ text: string }> };
    assert.ok(found.isError);
    assert.ok(found.content[0].text.startsWith("GITHUB_UNAVAILABLE: "));
    assert.equal(h.grantsOf(), 1);
  });

  it("marks a list the page cap stopped", async () => {
    const many = Array.from({ length: 100 }, (_, id) => ({ id, account }));
    const h = harness({
      "GET /user/installations": { status: 200, body: { installations: many } },
    });
    const { access } = await signedIn(h);
    const answer = await body(await rpc(h, access, whoami));
    const found = answer.result as { structuredContent: { complete: boolean } };
    assert.equal(found.structuredContent.complete, false);
  });
});

describe("/mcp messages", () => {
  it("decrypts nothing once the grant key has changed", async () => {
    const h = harness();
    const { access } = await signedIn(h);
    h.env.NIBFIN_MCP_GRANT_KEY = "OTHER-KEY-".repeat(5);
    assert.equal((await rpc(h, access, whoami)).status, 401);
  });

  it("refuses other origins, methods and tokens", async () => {
    // GitHub's check does not know the user access token sent below.
    const h = harness({ "POST /applications/Iv1.client/token": { status: 404 } });
    const { access, refresh: other } = await signedIn(h);
    assert.equal(
      (await rpc(h, access, whoami, { origin: "https://evil.example" })).status, 403);
    for (const method of ["GET", "DELETE"]) {
      const answer = await h.send("/mcp", { method });
      assert.equal(answer.status, 405);
      assert.equal(answer.headers.get("allow"), "POST");
    }
    const metadata =
      `resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`;
    assert.equal((await h.send("/mcp", { method: "POST" })).status, 400);
    const none = await h.send(
      "/mcp", { method: "POST", body: JSON.stringify(whoami) });
    assert.equal(none.status, 401);
    assert.equal(none.headers.get("www-authenticate"), `Bearer ${metadata}`);
    // No token was sent, so none is called invalid.
    assert.equal((await body(none)).error, undefined);
    const forged = access.replace(/.{5}$/, "AAAAA");
    const unknown = access.replace(/\.[\w-]{22}\./, `.${"A".repeat(22)}.`);
    for (const token of ["ghu_secret1", other, forged, unknown]) {
      const answer = await rpc(h, token, whoami);
      assert.equal(answer.status, 401);
      assert.equal(answer.headers.get("www-authenticate"),
        `Bearer error="invalid_token", ${metadata}`);
      assert.equal((await body(answer)).error, "invalid_token");
    }
  });

  it("answers the JSON-RPC cases", async () => {
    const h = harness();
    const { access } = await signedIn(h);
    for (const message of [
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 3, result: {} },
    ]) {
      assert.equal((await rpc(h, access, message)).status, 202);
    }
    for (const text of ["{", "[]", "1", "null", `"${"a".repeat(70_000)}"`]) {
      assert.equal((await rpc(h, access, text)).status, 400);
    }
    const code = async (message: object) =>
      ((await body(await rpc(h, access, message))).error as { code: number }).code;
    assert.equal(await code(call("prompts/list")), -32601);
    assert.equal(await code(call("tools/call", { name: "other" })), -32602);
    for (const [name, args] of [["request", []], ["pause", "x"], ["answer", {}]]) {
      const answer = await body(
        await rpc(h, access, call("tools/call", { name, arguments: args })));
      const found = answer.result as
        { isError: boolean; content: Array<{ text: string }> };
      assert.ok(found.isError);
      assert.ok(found.content[0].text.startsWith("ARGUMENTS_INVALID: "));
    }
    const version = await rpc(h, access, call("ping"),
      { "mcp-protocol-version": "1999-01-01" });
    assert.equal(version.status, 400);
  });
});

describe("a used up quota on the MCP routes", () => {
  it("is told on each of them with its reset time", async () => {
    for (const where of ["fetch", "object"] as const) {
      const h = harness();
      const { access, refresh: token, clientId } = await signedIn(h);
      const { state, cookie } = await consented(h, clientId);
      h.broken[where] = true;
      for (const [message, status] of [
        [call("ping"), 200], [{ method: "notifications/initialized" }, 503],
      ] as const) {
        const answer = await rpc(h, access, message);
        assert.equal(answer.status, status);
        const { error } = await body(answer) as
          { error: { message: string; data: Record<string, string> } };
        assert.equal(error.data.code, "CLOUDFLARE_QUOTA_EXCEEDED");
        assert.ok(error.message.includes(error.data.reset_at));
      }
      for (const answer of [
        await refresh(h, clientId, token),
        await h.send("/oauth/revoke", form({ token })),
      ]) {
        assert.equal(answer.status, 503);
        assert.ok(answer.headers.has("retry-after"));
        assert.equal((await body(answer)).error, "temporarily_unavailable");
      }
      const page = await h.send(callbackPath(state), { headers: { cookie } });
      assert.equal(page.status, 503);
      assert.ok((await page.text()).includes("starts anew at"));
    }
  });
});

describe("a grant object that fails", () => {
  it("is answered as the object answered, without a grant", async () => {
    const h = harness();
    const { access, refresh: token, clientId } = await signedIn(h);
    const { state, cookie } = await consented(h, clientId);
    h.broken.failed = true;
    assert.equal((await rpc(h, access, whoami)).status, 500);
    assert.equal((await refresh(h, clientId, token)).status, 500);
    const page = await h.send(callbackPath(state), { headers: { cookie } });
    assert.equal(page.status, 500);
    assert.ok((await page.text()).includes("The Worker failed"));
  });

  it("is answered without the text of an error that reached no answer", async () => {
    const h = harness();
    const { access, refresh: token, clientId } = await signedIn(h);
    h.broken.lost = true;
    for (const answer of [
      await rpc(h, access, whoami), await refresh(h, clientId, token),
    ]) {
      assert.equal(answer.status, 500);
      assert.equal((await body(answer)).code, "WORKER_FAILED");
    }
    assert.ok(!logs.join().includes("SECRET-DETAIL"));
  });
});

describe("a client's identity", () => {
  it("registers public clients with https or loopback redirects only", async () => {
    const h = harness();
    const send = async (text: string) => {
      const answer = await h.send("/oauth/register", { method: "POST", body: text });
      return [answer.status, (await body(answer)).error];
    };
    for (const text of ["{", "null", JSON.stringify({ a: "a".repeat(9000) })]) {
      assert.deepEqual(await send(text), [400, "invalid_client_metadata"]);
    }
    assert.deepEqual(await send(JSON.stringify({
      redirect_uris: [callbackUri], token_endpoint_auth_method: "client_secret_basic",
    })), [400, "invalid_client_metadata"]);
    for (const uris of [
      undefined, [], Array(11).fill(callbackUri), [1], ["http://evil.example/"],
      [`${callbackUri}#x`], ["javascript:alert(1)"], ["not a url"],
    ]) {
      assert.deepEqual(await send(JSON.stringify({ redirect_uris: uris })),
        [400, "invalid_redirect_uri"]);
    }
    const unnamed = await h.send("/oauth/register", {
      method: "POST",
      body: JSON.stringify(
        { redirect_uris: [callbackUri], token_endpoint_auth_method: "none" }),
    });
    const id = (await body(unnamed)).client_id as string;
    const page = await h.send(authorizePath({ client_id: id }));
    assert.ok((await page.text()).includes("An unnamed client"));
  });

  it("matches redirects exactly but for a loopback port", () => {
    const client = {
      id: "x",
      name: "",
      redirectUris: ["http://127.0.0.1/cb", "https://a.example/cb"],
    };
    assert.ok(redirectAllowed(client, "http://127.0.0.1:9/cb"));
    for (const other of [
      "http://evil.example/cb", "http://127.0.0.1:9/other",
      "http://localhost:9/cb", "https://a.example:9/cb",
      "https://a.example/cb?x=1",
    ]) {
      assert.equal(redirectAllowed(client, other), false);
    }
  });

  it("takes only a small document that names itself", async () => {
    const id = "https://c.example/client.json";
    const document = { client_id: id, client_name: "C", redirect_uris: [callbackUri] };
    const answering = (make: () => Response) => {
      const deps = fakeDeps();
      deps.fetch = () => Promise.resolve(make());
      return clientOf(deps, grantKey, id);
    };
    const of = (value: unknown, status = 200) =>
      answering(() => new Response(JSON.stringify(value), { status }));
    assert.equal((await of(document))?.name, "C");
    for (const value of [
      { ...document, client_id: "https://other.example/c" },
      { ...document, client_name: undefined },
      { ...document, redirect_uris: [] },
      { ...document, padding: "a".repeat(9000) },
      null,
    ]) {
      assert.equal(await of(value), undefined);
    }
    assert.equal(await of(document, 302), undefined);
    assert.equal(await answering(() => new Response("<html>")), undefined);
    for (const other of [
      "http://c.example/a", "https://c.example", "https://u@c.example/a",
      "https://:p@c.example/a", "https://c.example/a#b", "https://",
    ]) {
      assert.equal(await clientOf(fakeDeps(), grantKey, other), undefined);
    }
  });

  it("opens only its own boxes", async () => {
    const box = await seal(grantKey, "a", { x: 1 });
    assert.deepEqual(await open(grantKey, "a", box), { x: 1 });
    assert.equal(await open(grantKey, "b", box), undefined);
    assert.equal(await open(grantKey, "a", "!"), undefined);
    assert.equal(await macMatches(grantKey, "a", "!"), false);
  });

  it("reads a token answer without lifetimes", async () => {
    const deps = fakeDeps(
      { [tokenPath]: { status: 200, body: { access_token: "ghu_a" } } });
    const found = await userTokens(deps, {});
    assert.equal(found.accessToken, "ghu_a");
    assert.equal(found.refreshToken, undefined);
  });
});

describe("the App authorization revoked webhook", () => {
  const sign = (text: string) =>
    `sha256=${createHmac("sha256", "HOOK").update(text).digest("hex")}`;
  const delivery = (payload: object, event = "github_app_authorization") => {
    const text = JSON.stringify(payload);
    return new Request(`${origin}/webhook`, {
      method: "POST",
      headers: { "x-github-event": event, "x-hub-signature-256": sign(text) },
      body: text,
    });
  };
  const revoked = { action: "revoked", sender: { id: 100 } };

  it("deletes every grant of that user", async () => {
    const h = harness();
    const first = await signedIn(h);
    const second = await signedIn(h);
    const answer = await worker.fetch(delivery(revoked), h.env);
    assert.deepEqual(await body(answer), { state: "revoked" });
    assert.equal(h.grantsOf(), 0);
    for (const { access } of [first, second]) {
      assert.equal((await rpc(h, access, whoami)).status, 401);
    }
  });

  it("needs the event's name", async () => {
    const h = harness();
    const request = delivery(revoked);
    request.headers.delete("x-github-event");
    const answer = await worker.fetch(request, h.env);
    assert.equal((await body(answer)).code, "INSTALLATION_MISSING");
  });

  it("ignores other deliveries without an installation", async () => {
    const h = harness();
    await signedIn(h);
    for (const request of [
      delivery(revoked, "ping"),
      delivery({ ...revoked, action: "granted" }),
      delivery({ action: "revoked" }),
      delivery({ action: "revoked", sender: { id: 0 } }),
    ]) {
      const answer = await worker.fetch(request, h.env);
      assert.equal((await body(answer)).code, "INSTALLATION_MISSING");
    }
    assert.equal(h.grantsOf(), 1);
  });

  it("passes on a used up quota", async () => {
    for (const where of ["fetch", "object"] as const) {
      const h = harness();
      h.broken[where] = true;
      const answer = await worker.fetch(delivery(revoked), h.env);
      assert.equal(answer.status, 503);
      assert.equal((await body(answer)).code, "CLOUDFLARE_QUOTA_EXCEEDED");
    }
  });

  it("reaches the grant routes of the user's object", async () => {
    const globals = globalThis as Record<string, unknown>;
    globals.WebSocketRequestResponsePair = FakeResponsePair;
    try {
      const { env } = harness();
      const object = new NibfinQueue(new FakeState(), env);
      const post = (path: string) => object.fetch(new Request(
        `https://worker.internal${path}`, { method: "POST", body: "{}" }));
      assert.equal((await post("/mcp/revoke-all")).status, 200);
      assert.equal((await post("/mcp/other")).status, 404);
      const outside = await worker.fetch(
        new Request(`${origin}/mcp/revoke-all`, { method: "POST" }), env);
      assert.equal(outside.status, 404);
      const routed = await worker.fetch(
        new Request(`${origin}/.well-known/oauth-protected-resource`), env);
      assert.equal(routed.status, 200);
    } finally {
      delete globals.WebSocketRequestResponsePair;
    }
  });
});

describe("MCP exclusion", () => {
  const exclusion = (args: unknown) =>
    call("tools/call", { name: "exclusion", arguments: args });
  const issue = { repo: "o/r", issue: 7 };

  /** A signed-in client of a Worker whose Issue `o/r#7` waits for a choice. */
  async function waiting() {
    const h = harness();
    const { access } = await signedIn(h);
    h.env.NIBFIN_APP_PRIVATE_KEY = appKey;
    const github = new FakeGitHub();
    const cause = "<!-- nibfin:pending -->\nStop.";
    github.core(cause);
    github.core(`<!-- nibfin:repair -->\n${optionsRecordBody(pendingDigest(cause))}`);
    const signIn = h.deps.fetch;
    h.deps.fetch = (input, init) => {
      const path = new URL(input as string).pathname;
      return path === "/app" || path === "/user" || path.startsWith("/repos/")
        ? github.fetch(input, init)
        : signIn(input, init);
    };
    const ask = async (args: unknown) => (await body(
      await rpc(h, access, exclusion(args)))) as {
      error?: { code: number };
      result: {
        isError?: boolean;
        content: Array<{ text: string }>;
        structuredContent: Record<string, unknown>;
      };
    };
    return { h, access, github, ask };
  }

  it("reads, previews and answers after the user confirms", async () => {
    const { h, access, github, ask } = await waiting();
    const list = await body(await rpc(h, access, call("tools/list")));
    const { tools } = list.result as {
      tools: Array<{ name: string; description: string }>;
    };
    const tool = tools.find((t) => t.name === "exclusion");
    assert.match(tool!.description, /confirmed answer .* removes `pending`/);

    const found = (await ask(issue)).result.structuredContent;
    assert.equal(found.state, "waiting-for-choice");
    assert.match(found.next as string, /advice is for answering on GitHub/);
    assert.match(found.next as string, /removes `pending` itself/);
    const record = github.comments.at(-1)!.body as string;
    assert.equal(found.advice, parseRecordText(record).advice);

    const preview = (await ask({ ...issue, option: 2 })).result.structuredContent;
    assert.match(preview.next as string, /^Nothing was changed/);
    assert.deepEqual(github.writes(), []);

    const done = (await ask({ ...issue, option: 2, ref: preview.ref, yes: true }))
      .result.structuredContent;
    assert.equal(done.written, true);
    assert.deepEqual(github.labels, []);
    assert.ok(github.calls.every((c) => c.path === "/app" ||
      c.auth === "Bearer ghu_secret1"));
  });

  it("tells a person what to do, and reports a refusal", async () => {
    const { github, ask } = await waiting();
    github.comments.pop();
    const found = (await ask(issue)).result.structuredContent;
    assert.equal(found.state, "needs-person");
    assert.equal(found.record, null);
    const next = found.next as string;
    assert.match(next, /answer tool/);
    assert.match(next, new RegExp(String((found.cause as { url: string }).url)));
    assert.doesNotMatch(next, /Follow the steps/);
    assert.match(next, /comment on the Issue on GitHub, then runs resume/);
    const refused = (await ask({ ...issue, reply: "Go on." })).result;
    assert.equal(refused.isError, true);
    assert.match(refused.content[0].text, /^NOT_WAITING_FOR_CHOICE: /);
    assert.deepEqual(github.writes(), []);
  });

  it("keeps the fallback for a record-like comment by someone else", async () => {
    const { github, ask } = await waiting();
    const record = github.comments.pop()!;
    github.add(6, "mallory", `<!-- nibfin:repair -->\n${record.body as string}`);
    const found = (await ask(issue)).result.structuredContent;
    assert.equal(found.state, "needs-person");
    assert.equal(found.record, null);
    assert.match(found.next as string, /then runs resume/);
  });

  it("gives the Issue's link when no comment stopped it", async () => {
    const { github, ask } = await waiting();
    github.comments.length = 0;
    const found = (await ask(issue)).result.structuredContent;
    assert.equal(found.cause, null);
    assert.match(found.next as string, /https:\/\/github\.com\/o\/r\/issues\/7\./);
  });

  it("keeps the steps text for a record with steps", async () => {
    const { github, ask } = await waiting();
    github.comments.length = 0;
    for (const name of ["pending.md", "steps.md"]) {
      github.core(readFileSync(
        new URL(`testdata/exclusion/${name}`, import.meta.url), "utf8"));
    }
    const found = (await ask(issue)).result.structuredContent;
    assert.equal(found.state, "needs-person");
    assert.equal(found.next, "Follow the steps yourself, then run resume.");
  });

  it("sends a record with unreadable options to a GitHub comment", async () => {
    const { github, ask } = await waiting();
    github.comments.pop();
    const cause = "<!-- nibfin:pending -->\nStop.";
    github.core(`<!-- nibfin:repair -->\n${formatRepairRecord(
      { for: pendingDigest(cause), status: "waiting-for-choice", action: "options",
        handled: [] },
      { category: "E, product decision", reason: "r", evidence: "e", done: "d",
        advice: "a", details: formatOptions(options.slice(0, 1)) },
    )}`);
    const found = (await ask(issue)).result.structuredContent;
    assert.equal(found.state, "needs-person");
    const record = found.record as { url: string };
    assert.match(found.next as string, /comment on the Issue on GitHub/);
    assert.match(found.next as string, new RegExp(record.url));
    assert.match(found.next as string, /then runs resume/);
  });

  it("adds nothing for a user who cannot answer", async () => {
    const { github, ask } = await waiting();
    github.push = false;
    const found = (await ask(issue)).result.structuredContent;
    assert.equal(found.state, "waiting-for-choice");
    assert.equal(found.next, undefined);
  });

  it("adds nothing while Nibfin is repairing", async () => {
    const { github, ask } = await waiting();
    github.comments.pop();
    const cause = "<!-- nibfin:pending -->\nStop.";
    github.core(`<!-- nibfin:repair -->\n${formatRepairRecord(
      { for: pendingDigest(cause), status: "repairing", action: "retry",
        handled: [] },
      { category: "A", reason: "r", evidence: "e", done: "d", advice: "a" },
    )}`);
    const found = (await ask(issue)).result.structuredContent;
    assert.equal(found.state, "repairing");
    assert.equal(found.next, undefined);
  });

  it("says a closed Issue has nothing to answer", async () => {
    const { github, ask } = await waiting();
    github.state = "closed";
    const found = (await ask(issue)).result.structuredContent;
    assert.equal(found.closed, true);
    assert.match(found.next as string, /closed.*nothing to answer/);
  });

  it("refuses arguments that do not fit the tool", async () => {
    const { github, ask } = await waiting();
    for (const args of [
      undefined, null, [], { issue: 7 }, { repo: "o", issue: 7 },
      { repo: "o/r" }, { ...issue, extra: 1 }, { ...issue, option: 0 },
      { ...issue, reply: 1 }, { ...issue, option: 1, reply: "x" },
      { ...issue, issue: 1e300 }, { ...issue, option: 1e300 },
      { ...issue, ref: 1 }, { ...issue, yes: "yes" }, { ...issue, yes: true },
      { ...issue, option: 1, yes: true },
    ]) {
      assert.equal((await ask(args)).error!.code, -32602, JSON.stringify(args));
    }
    assert.deepEqual(github.calls, []);
  });
});
