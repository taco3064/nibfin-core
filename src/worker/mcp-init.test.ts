// The MCP tool `init`, driven through `/mcp` with a grant of the grant object's own code
// and the installation object over a fake GitHub.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import "./fake-cloudflare.test.ts";
import { FakeGitHub, installationObject, token } from "./fake-init.test.ts";
import { appKey, FakeStorage, ownerId } from "./fake-worker.test.ts";

const { mcpRoutes } = await import("./mcp.ts");
const { Grants } = await import("./mcp-grants.ts");
const { initTool } = await import("./mcp-init.ts");
const { failure } = await import("./http.ts");
const { readConfig } = await import("./config.ts");

let logMock: ReturnType<typeof mock.method>;
beforeEach(() => {
  logMock = mock.method(console, "log", () => {});
});
afterEach(() => logMock.mock.restore());

const origin = "https://w.example";
const verifier = "v".repeat(43);

interface Result {
  content: Array<{ text: string }>;
  structuredContent?: {
    code?: string;
    hash?: string;
    install_url?: string;
    apply?: { state?: string; used?: number };
    readback?: { state?: string };
  };
  isError?: boolean;
}

/** `/mcp` for a signed-in user; `object` answers for the installation object. */
async function signedIn(github = new FakeGitHub()) {
  const w = installationObject(github);
  const env = {
    NIBFIN_APP_CLIENT_ID: "Iv1.client",
    NIBFIN_APP_PRIVATE_KEY: appKey,
    NIBFIN_WEBHOOK_SECRET: "HOOK",
    NIBFIN_APP_CLIENT_SECRET: "CLIENT-SECRET-VALUE",
    NIBFIN_MCP_GRANT_KEY: "GRANT-KEY-".repeat(5),
    QUEUE: {
      idFromName: (name: string) => name,
      get: (id: unknown) => ({
        fetch: async (request: Request): Promise<Response> => {
          if (String(id).startsWith("mcp-user:")) {
            try {
              return await grants.route(request);
            } catch (error) {
              return failure(error);
            }
          }
          seen.push(request.headers.get("nibfin-subrequests-used")!);
          const answer = await object.handle(request);
          await w.state.idle();
          return answer;
        },
      }),
    },
  };
  /** The count each request to the installation object arrived with. */
  const seen: string[] = [];
  const object = { handle: w.handle };
  const refreshed = { access_token: "ghu_NEW", expires_in: 28800 };
  const deps = {
    ...w.deps,
    fetch: (input: string | URL | Request, init?: RequestInit) =>
      (input === "https://github.com/login/oauth/access_token"
        ? Promise.resolve(Response.json(refreshed))
        : github.fetch(input, init)),
  };
  const grants = new Grants(new FakeStorage(), env, deps);
  const grant = async (path: string, body: object) =>
    await (await grants.route(new Request(`${origin}/mcp/${path}`, {
      method: "POST",
      body: JSON.stringify(body),
    }))).json() as { code: string; access_token: string };
  const client = {
    clientId: "client",
    redirectUri: "https://c.example/cb",
    resource: `${origin}/mcp`,
  };
  const { code } = await grant("grants", {
    ...client,
    userId: ownerId,
    challenge: createHash("sha256").update(verifier).digest("base64url"),
    github: { accessToken: token, refreshToken: "ghr_1", expiresIn: 28800 },
  });
  const issued = await grant("exchange", { ...client, token: code, verifier });
  const send = (args?: object) =>
    mcpRoutes(deps, env, readConfig(env), new Request(`${origin}/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${issued.access_token}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "init", arguments: args },
      }),
    }));
  const call = async (args?: object) => {
    const answer = await send(args);
    const { result, error } = await answer.json() as
      { result: Result; error?: { code?: number; data?: { code?: string } } };
    const said = result?.content.map((item) => item.text).join("\n");
    return { status: answer.status, result, said, error };
  };
  const hashOf = async (repo = "acme/app") =>
    (await call({ repo })).result.structuredContent!.hash!;
  return { ...w, call, hashOf, object, seen, send };
}

describe("the MCP tool init", () => {
  it("shows the plan, then applies it and reads it back", async () => {
    const w = await signedIn();
    const plan = await w.call({ repo: "github.com/acme/app" });
    assert.match(plan.said, /Plan of init for acme\/app/);
    assert.match(plan.said, /register acme\/app: not registered → registered/);
    assert.match(plan.said, /None of your stations serves this installation/);
    assert.match(plan.said, /only if they agree/i);
    assert.deepEqual(w.github.writes(), []);
    // Grant access and the installation read came before the object's call.
    assert.deepEqual(w.seen, ["3"]);

    const hash = plan.result.structuredContent!.hash;
    const done = await w.call({ repo: "acme/app", hash });
    const data = done.result.structuredContent!;
    assert.equal(data.apply!.state, "applied");
    // The new registration's offline limit read leaves the read-back too little room.
    assert.equal(data.readback!.state, "partial");
    assert.match(done.said, /- register: done/);
    assert.equal(done.result.isError, undefined);
    // The read-back's request carries the apply's count and itself.
    assert.equal(Number(w.seen[2]), data.apply!.used! + 1);

    const again = await w.call({ repo: "acme/app", hash });
    assert.match(again.said, /Apply: applied\nRead-back: confirmed/);
    assert.match(again.said, /- register: confirmed/);
    assert.match(again.said, /None of your stations/);
    const shown = await w.call({ repo: "acme/app" });
    assert.match(shown.said, /register acme\/app: no change needed/);
  });

  it("prints a working init command and says when a station starts", async () => {
    const w = await signedIn();
    const plan = await w.call({ repo: "acme/app" });
    const hash = plan.result.structuredContent!.hash;
    await w.call({ repo: "acme/app", hash });
    const again = await w.call({ repo: "acme/app", hash });
    for (const said of [plan.said, again.said]) {
      assert.match(said, /gh nibfin init -R acme\/app/);
      assert.match(said, /added with `gh nibfin station add` before any `init`/);
      assert.match(said, /does not start until this command runs on its machine/);
      assert.doesNotMatch(said, /gh nibfin init acme\/app/);
    }
  });

  it("describes every kind of change an admin's init makes", () => {
    const text = initTool.description;
    assert.match(text, /only registers/);
    assert.match(text, /labels/);
    assert.match(text, /repository settings/);
    assert.match(text, /ruleset on the default branch/);
    assert.match(text, /PR that deletes old Nibfin workflow files/);
    assert.doesNotMatch(text, /\bR\d+\.\d+\b/);
  });

  it("does not mention a station when one serves the installation", async () => {
    const w = await signedIn();
    await w.storage.put(`host:${ownerId}:desk`, { userId: ownerId, name: "desk" });
    assert.doesNotMatch((await w.call({ repo: "acme/app" })).said, /stations/);
  });

  it("says what a partial apply left, and to call again", async () => {
    const w = await signedIn();
    const hash = await w.hashOf();
    const { handle } = w;
    w.object.handle = (request) => {
      request.headers.set("nibfin-subrequests-used", "35");
      return handle(request);
    };
    const done = await w.call({ repo: "acme/app", hash });
    assert.equal(done.result.structuredContent!.apply!.state, "partial");
    assert.match(done.said, /label:pending: not done/);
    assert.match(done.said, /again with the same hash/);
  });

  it("repeats the read-back's notes", async () => {
    const w = await signedIn();
    w.github.admin = false;
    const done = await w.call({ repo: "acme/app", hash: await w.hashOf() });
    assert.match(done.said, /Read-back: confirmed[^]*Note: you are not an admin/);
  });

  it("reports a read-back that GitHub fails", async () => {
    const w = await signedIn();
    const hash = await w.hashOf();
    const { handle } = w;
    w.object.handle = (request) => {
      if (request.url.endsWith("/readback")) {
        // Room for the read-back after the new registration's offline limit read.
        request.headers.set("nibfin-subrequests-used", "10");
        w.github.fail["GET /repos/acme/app"] = { status: 404 };
      }
      return handle(request);
    };
    const done = await w.call({ repo: "acme/app", hash });
    assert.equal(done.result.isError, true);
    assert.match(done.said, /REPO_UNREADABLE/);
  });

  it("asks to call again after a read-back that did not fit", async () => {
    const w = await signedIn();
    const hash = await w.hashOf();
    const { handle } = w;
    w.object.handle = (request) => {
      if (request.url.endsWith("/readback")) {
        request.headers.set("nibfin-subrequests-used", "45");
      }
      return handle(request);
    };
    const done = await w.call({ repo: "acme/app", hash });
    assert.equal(done.result.structuredContent!.readback!.state, "partial");
    assert.match(done.said, /again with the same hash/);
    assert.doesNotMatch(done.said, /not confirmed/);
    assert.equal(done.result.isError, undefined);
  });

  it("skips the read-back that no longer fits", async () => {
    const w = await signedIn();
    const hash = await w.hashOf();
    const { handle } = w;
    w.object.handle = async (request) => {
      const answer = await handle(request);
      answer.headers.set("nibfin-subrequests-used", "49");
      return answer;
    };
    const done = await w.call({ repo: "acme/app", hash });
    assert.match(done.said, /read-back did not fit/);
    assert.match(done.said, new RegExp(hash));
    assert.equal(done.result.structuredContent!.readback, undefined);
  });

  it("asks to call again for a plan that does not fit", async () => {
    const w = await signedIn();
    const { handle } = w;
    w.object.handle = (request) => {
      request.headers.set("nibfin-subrequests-used", "45");
      return handle(request);
    };
    const plan = await w.call({ repo: "acme/app" });
    assert.match(plan.said, /did not fit/);
    assert.equal(plan.result.structuredContent!.hash, undefined);
  });

  it("asks to confirm a changed plan", async () => {
    const w = await signedIn();
    const hash = await w.hashOf();
    w.github.withOldWorkflows();
    const changed = await w.call({ repo: "acme/app", hash });
    assert.match(changed.said, /PLAN_CHANGED/);
    assert.match(changed.said, /nibfin-issue\.yml: present → absent/);
    assert.deepEqual(w.github.writes(), []);
  });

  it("reports a read-back that differs and a refused write", async () => {
    const w = await signedIn();
    const hash = await w.hashOf();
    w.github.fail["POST /repos/acme/app/labels"] = { status: 403 };
    const refused = await w.call({ repo: "acme/app", hash });
    assert.equal(refused.result.isError, true);
    assert.match(refused.said, /GITHUB_API_FAILED/);

    const other = await signedIn();
    other.github.admin = false;
    const confirm = await other.hashOf();
    const { handle } = other;
    other.object.handle = async (request) => {
      if (request.url.endsWith("/readback")) {
        await other.storage.delete(`userrepo:${ownerId}:acme/app`);
        other.github.admin = true;
      }
      return handle(request);
    };
    const differs = await other.call({ repo: "acme/app", hash: confirm });
    assert.equal(differs.result.isError, true);
    assert.match(differs.said, /NOT_APPLIED/);
  });

  it("says where the App is not installed, without asking the object", async () => {
    const w = await signedIn();
    w.github.installed = undefined;
    w.github.admin = false;
    const missing = await w.call({ repo: "acme/app" });
    assert.equal(missing.result.isError, true);
    assert.match(missing.said, /APP_NOT_INSTALLED.*ask an admin/);
    assert.match(missing.result.structuredContent!.install_url!, /installations\/new$/);
    assert.deepEqual(w.seen, []);
  });

  it("answers the object's refusal of a plan", async () => {
    const w = await signedIn();
    w.github.push = false;
    w.github.admin = false;
    const refused = await w.call({ repo: "acme/app" });
    assert.equal(refused.result.isError, true);
    assert.match(refused.said, /REPO_WRITE_REQUIRED/);
  });

  it("refuses arguments it cannot use", async () => {
    const w = await signedIn();
    for (const [args, code] of [
      [{ repo: "ghe.example.com/o/app" }, "INVALID_ARGUMENT"],
      [{ repo: "a/b/c/d" }, "INVALID_ARGUMENT"],
      [{ repo: "o/.." }, "REPO_INVALID"],
      [{ repo: "acme/app", hash: "no" }, "INVALID_ARGUMENT"],
    ] as const) {
      const answer = await w.call(args);
      assert.equal(answer.result.isError, true);
      assert.match(answer.said, new RegExp(code));
    }
    // Against the tool's schema, as every tool's arguments are.
    for (const args of [undefined, { repo: "acme/app", hash: 1 }]) {
      assert.equal((await w.call(args)).error!.code, -32602);
    }
    assert.deepEqual(w.github.calls, []);
  });

  it("refreshes a refused token once and counts what it took", async () => {
    const w = await signedIn();
    w.github.fail["GET /user"] = { status: 401, times: 4 };
    const plan = await w.call({ repo: "acme/app" });
    assert.match(plan.said, /Plan of init/);
    // The refresh, the grant request and the first attempt's calls stay counted.
    assert.ok(Number(w.seen[1]) > Number(w.seen[0]) + 3);
  });

  it("reports a used up quota", async () => {
    const w = await signedIn();
    w.object.handle = () => Promise.resolve(failure(
      new Error("Exceeded allowed rows read in Durable Objects free tier.")));
    const answer = await w.call({ repo: "acme/app" });
    assert.equal(answer.error!.data!.code, "CLOUDFLARE_QUOTA_EXCEEDED");
  });
});

describe("the MCP tool init's discovery cursor", () => {
  const ci = (count: number) => new FakeGitHub().withCi(
    ...Array.from({ length: count }, (_, at) =>
      ({ id: at + 1, name: `W${at}`, file: `w${at}.yml`, jobs: [`job ${at}`] })));
  const named = (said: string) => /discovery "([^"]+)"/.exec(said)![1];

  it("passes the cursor from the plan to apply and read-back", async () => {
    const github = ci(7);
    github.labels = ["request", "scope", "shaped", "delivered", "pause", "pending"];
    const w = await signedIn(github);
    const first = await w.call({ repo: "acme/app" });
    assert.match(first.said, /did not fit[^]*call init again with discovery "/);
    const plan = await w.call({ repo: "acme/app", discovery: named(first.said) });
    assert.match(plan.said, /call init again with hash "[^"]+" and discovery "/);
    const { hash } = plan.result.structuredContent!;
    const discovery = named(plan.said);

    const { handle } = w;
    const sent: unknown[] = [];
    w.object.handle = async (request) => {
      sent.push(await request.clone().json());
      return handle(request);
    };
    const done = await w.call({ repo: "acme/app", hash, discovery });
    assert.match(done.said, /Apply: applied/);
    assert.deepEqual(sent, [{ hash, discovery }, { discovery }]);
    assert.match(done.said, new RegExp(`hash "${hash}" and discovery "${discovery}"`));
  });

  it("names the cursor of a read-back that did not fit or fit at all", async () => {
    for (const used of ["45", "49"]) {
      const w = await signedIn(ci(1));
      const plan = await w.call({ repo: "acme/app" });
      const { hash } = plan.result.structuredContent!;
      const discovery = named(plan.said);
      const { handle } = w;
      w.object.handle = async (request) => {
        if (used === "45" && request.url.endsWith("/readback")) {
          request.headers.set("nibfin-subrequests-used", used);
        }
        const answer = await handle(request);
        if (used === "49") {
          answer.headers.set("nibfin-subrequests-used", used);
        }
        return answer;
      };
      const done = await w.call({ repo: "acme/app", hash, discovery });
      assert.equal(named(done.said), discovery);
    }
  });
});
