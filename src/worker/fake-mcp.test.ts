// A harness for the MCP routes: the Worker's grant objects over fakes, whatever
// installation objects a test gives, and helpers that sign a client in and call tools.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import "./fake-cloudflare.test.ts";
import {
  appKey,
  fakeDeps,
  FakeStorage,
  type Reply,
} from "./fake-worker.test.ts";

const { mcpRoutes } = await import("./mcp.ts");
const { Grants } = await import("./mcp-grants.ts");
const { readConfig } = await import("./config.ts");
const { failure } = await import("./http.ts");

export const origin = "https://w.example";
export const callbackUri = "https://claude.ai/api/mcp/auth_callback";
export const verifier = "v".repeat(43);
export const sha = (text: string) => createHash("sha256").update(text).digest();
export const challenge = sha(verifier).toString("base64url");
export const grantKey = "GRANT-KEY-".repeat(5);
export const quotaText = "Exceeded allowed rows written in Durable Objects free tier.";
export const hour = 60 * 60_000;

export const tokenPath = "POST /login/oauth/access_token";
export const githubTokens = (n: number): Reply => ({
  status: 200,
  body: {
    access_token: `ghu_secret${n}`,
    expires_in: 28800,
    refresh_token: `ghr_secret${n}`,
    refresh_token_expires_in: 15897600,
  },
});
export const user: Reply = { status: 200, body: { id: 100, login: "ann" } };
export const account = { id: 100, login: "ann", type: "User" };
const installations: Reply = {
  status: 200,
  body: { total_count: 1, installations: [{ id: 42, account }] },
};

export function harness(
  routes: Record<string, Reply | Reply[]> = {},
  /** What each installation's object answers, by its id. */
  objects: Record<number, (request: Request) => Promise<Response>> = {},
) {
  const deps = fakeDeps({
    [tokenPath]: [githubTokens(1), githubTokens(2)],
    "GET /user": user,
    "GET /user/installations": installations,
    ...routes,
  });
  const storages = new Map<string, FakeStorage>();
  const grants = new Map<string, InstanceType<typeof Grants>>();
  const broken = { fetch: false, object: false, failed: false, lost: false };
  const env = {
    QUEUE: {
      idFromName: (name: string) => name,
      get: (id: unknown) => ({
        fetch: async (request: Request): Promise<Response> => {
          if (broken.fetch) {
            throw new Error(quotaText);
          }
          if (broken.object) {
            return failure(new Error(quotaText));
          }
          if (broken.lost) {
            throw new Error("SECRET-DETAIL");
          }
          if (broken.failed) {
            return failure(new Error("storage failed"));
          }
          const name = String(id);
          const installation = /^installation:(\d+)$/.exec(name)?.[1];
          if (installation !== undefined) {
            return objects[Number(installation)](request);
          }
          if (!grants.has(name)) {
            storages.set(name, new FakeStorage());
            grants.set(name, new Grants(storages.get(name)!, env, deps));
          }
          try {
            return await grants.get(name)!.route(request);
          } catch (error) {
            return failure(error);
          }
        },
      }),
    },
    NIBFIN_APP_CLIENT_ID: "Iv1.client",
    NIBFIN_APP_PRIVATE_KEY: appKey,
    NIBFIN_WEBHOOK_SECRET: "HOOK",
    NIBFIN_APP_CLIENT_SECRET: "CLIENT-SECRET-VALUE",
    NIBFIN_MCP_GRANT_KEY: grantKey,
  };
  const send = async (path: string, init: RequestInit = {}) => {
    try {
      const request = new Request(`${origin}${path}`, init);
      return await mcpRoutes(deps, env, readConfig(env), request);
    } catch (error) {
      return failure(error);
    }
  };
  const stored = () => JSON.stringify(
    [...storages.values()].map((storage) => [...storage.data]));
  const grantsOf = () => storages.get("mcp-user:100")?.data.size ?? 0;
  return { deps, env, send, storages, stored, grantsOf, broken };
}

export type Harness = ReturnType<typeof harness>;

export const form = (
  fields: Record<string, string>,
  headers: Record<string, string> = {},
) => ({
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
  body: new URLSearchParams(fields).toString(),
});

export const body = async (response: Response) =>
  await response.json() as Record<string, unknown>;

export async function registered(h: Harness, redirect = callbackUri): Promise<string> {
  const answer = await h.send("/oauth/register", {
    method: "POST",
    body: JSON.stringify({ redirect_uris: [redirect], client_name: "<Claude>" }),
  });
  assert.equal(answer.status, 201);
  return (await body(answer)).client_id as string;
}

export const authorizePath = (fields: Record<string, string>) =>
  `/oauth/authorize?${new URLSearchParams({
    response_type: "code",
    redirect_uri: callbackUri,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "client-state",
    resource: `${origin}/mcp`,
    ...fields,
  }).toString()}`;

export async function consented(h: Harness, clientId: string, redirect = callbackUri) {
  const page = await h.send(
    authorizePath({ client_id: clientId, redirect_uri: redirect }));
  assert.equal(page.status, 200);
  const html = await page.text();
  const sealed = /name="request" value="([\w-]+)"/.exec(html)![1];
  const answer = await h.send(
    "/oauth/authorize",
    form({ request: sealed }, { "sec-fetch-site": "same-origin" }));
  assert.equal(answer.status, 302);
  const github = new URL(answer.headers.get("location")!);
  const cookie = answer.headers.get("set-cookie")!.split(";")[0];
  return { page, html, sealed, github, cookie, state: github.searchParams.get("state")! };
}

export const callbackPath = (state: string, query = "code=gh-code") =>
  `/oauth/callback?${query}&state=${state}`;

export async function codeFor(h: Harness, clientId: string, redirect = callbackUri) {
  const { state, cookie } = await consented(h, clientId, redirect);
  const answer = await h.send(callbackPath(state), { headers: { cookie } });
  assert.equal(answer.status, 302);
  return new URL(answer.headers.get("location")!).searchParams.get("code")!;
}

export const exchange = (h: Harness, clientId: string, code: string, extra = {}) =>
  h.send("/oauth/token", form({
    grant_type: "authorization_code",
    code,
    code_verifier: verifier,
    client_id: clientId,
    redirect_uri: callbackUri,
    ...extra,
  }));

export const refresh = (h: Harness, clientId: string, token: string, extra = {}) =>
  h.send("/oauth/token", form({
    grant_type: "refresh_token",
    refresh_token: token,
    client_id: clientId,
    ...extra,
  }));

interface Tokens {
  clientId: string;
  access: string;
  refresh: string;
}

export async function signedIn(h: Harness): Promise<Tokens> {
  const clientId = await registered(h);
  const answer = await exchange(h, clientId, await codeFor(h, clientId));
  assert.equal(answer.status, 200);
  const got = await body(answer);
  return {
    clientId,
    access: got.access_token as string,
    refresh: got.refresh_token as string,
  };
}

export const rpc = (
  h: Harness,
  token: string,
  message: unknown,
  headers: Record<string, string> = {},
) =>
  h.send("/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, ...headers },
    body: typeof message === "string" ? message : JSON.stringify(message),
  });

export const call = (method: string, params?: object) =>
  ({ jsonrpc: "2.0", id: 1, method, params });
export const whoami = call("tools/call", { name: "whoami" });
