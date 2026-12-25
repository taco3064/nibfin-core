// Fixtures of the `next_steps` tests: a fake GitHub, scripted installation objects, and
// helpers that call the tool through the MCP endpoint or directly.
import assert from "node:assert/strict";
import "./fake-cloudflare.test.ts";
import {
  call,
  harness,
  quotaText,
  rpc,
  signedIn,
} from "./fake-mcp.test.ts";
import type { Reply } from "./fake-worker.test.ts";
import { causeDigest } from "./exclusion.ts";
import { noAnswerCode } from "./bounded-forward.ts";
import { OutOfRoom } from "./subrequests.ts";
import { readConfig } from "./config.ts";
import { nextTool } from "./mcp-next-tool.ts";

const { failure, json } = await import("./http.ts");

export const now = Date.parse("2026-12-13T12:00:00Z");
export const bot = 367379611;
/** A GitHub answer: what `Reply` is, without its "network" failure. */
export interface Answer {
  status: number;
  body?: unknown;
}

export const ok = (body: unknown): Answer => ({ status: 200, body });

export interface Host {
  user_id: number;
  name: string;
  login: string;
  code: boolean;
  online: boolean;
  created_at: string;
}

export const host = (online = true, user_id = 100, name = "box"): Host =>
  ({ user_id, name, login: "ann", code: false, online, created_at: "2026-12-01" });

export type Failing = "failed" | "timeout" | "quota";

/** What one installation's object answers. */
export interface Obj {
  mine?: { repos: string[]; hosts: string[] } | Failing;
  hosts?: Host[] | Failing;
  projects?:
    | Array<{ repos: Array<{ id?: number; name: string }>; latest: number }>
    | "failed";
}

export const broken = (what: Failing): Response => {
  if (what === "quota") {
    return failure(new Error(quotaText));
  }
  return json(what === "timeout" ? 504 : 500, {
    code: what === "timeout" ? noAnswerCode : "SOMETHING_BROKE",
    message: "broken",
  });
};

/** The object of installation `id`; every ask is recorded in `asked`. */
export function objectOf(obj: Obj, asked: string[] = []) {
  return (request: Request): Promise<Response> => {
    const path = new URL(request.url).pathname.replace(/^\/installations\/\d+/, "");
    asked.push(path);
    const body = path === "/mine"
      ? obj.mine ?? { repos: [], hosts: [] }
      : path === "/hosts"
        ? obj.hosts === undefined
          ? { hosts: [] }
          : typeof obj.hosts === "string"
            ? obj.hosts
            : { hosts: obj.hosts }
        : obj.projects === undefined
          ? { projects: [] }
          : obj.projects === "failed"
            ? "failed" as const
            : { projects: obj.projects };
    return Promise.resolve(typeof body === "string" ? broken(body) : json(200, body));
  };
}

export const installation = (id: number, login: string) => ({
  id,
  account: { login, type: login === "ann" ? "User" : "Organization", id: id + 1000 },
  permissions: {},
  events: [],
  html_url: `https://github.com/settings/installations/${id}`,
  repository_selection: "all",
});

export const installationsOf = (...list: Array<[number, string]>): Answer => ok({
  total_count: list.length,
  installations: list.map(([id, login]) => installation(id, login)),
});

export const covers = (...names: string[]): Answer => ok({
  total_count: names.length,
  repositories: names.map((full_name, i) => ({
    id: i + 1,
    full_name,
    permissions: { push: true },
    private: true,
    html_url: `https://github.com/${full_name}`,
  })),
});

/** An Issue as the person view's search answers it. */
export const node = (repo: string, number: number, labels = ["pending"]) => ({
  number,
  title: `Secret title ${number}`,
  url: `https://github.com/${repo}/issues/${number}`,
  createdAt: `2026-12-0${number}T00:00:00Z`,
  repository: { nameWithOwner: repo, viewerPermission: "ADMIN" },
  labels: { nodes: labels.map((name) => ({ name })) },
  issueDependenciesSummary: { totalBlockedBy: 0 },
  blockedBy: { nodes: [] },
});

export const search = (nodes: unknown[], next = false): Answer => ok({
  data: {
    search: {
      issueCount: nodes.length,
      pageInfo: { hasNextPage: next, endCursor: "c" },
      nodes,
    },
  },
});

export const pendingBody = "<!-- nibfin:pending -->\nNibfin stopped.";

export async function record(status: string, action: string) {
  return "<!-- nibfin:repair -->\n" +
    `<!-- nibfin:repair-state for=${await causeDigest(pendingBody)} ` +
    `status=${status} action=${action} handled= -->\n` +
    "- Category: E\n- Reason: Two merges conflict.\n- Done: Nothing.\n" +
    "- Advice: Choose.\n";
}

export const said = (id: number, body: string) => ({
  fullDatabaseId: String(id),
  url: `https://github.com/c/${id}`,
  body,
  createdAt: "2026-12-02T00:00:00Z",
  updatedAt: "2026-12-02T00:00:00Z",
  author: { __typename: "Bot", login: "nibfin" },
});

/** The history of the Issues of one batch, each with the comments given. */
export const histories = (...list: unknown[][]): Answer => ok({
  data: Object.fromEntries(list.map((comments, i) => [`i${i}`, {
    issue: {
      comments: { pageInfo: { hasNextPage: false }, nodes: comments },
      timelineItems: { pageInfo: { hasPreviousPage: false }, nodes: [] },
    },
  }])),
});

export interface Entry {
  stage: string;
  role: string;
  output: number;
  retry?: number;
  /** 1 when `retry` counts tokens, unless given. */
  retries?: number;
  runs?: number;
}

/** A usage comment holding one entry per `Entry`. */
export function usageBody(entries: Entry[], padding = 0): string {
  const record = entries.map((entry, i) => {
    const { stage, role, output, retry = 0, runs = 1 } = entry;
    return {
      job: `j${i}`,
      stage,
      role,
      runs,
      total: { output },
      retries: retry > 0 ? entry.retries ?? 1 : 0,
      retry: retry > 0 ? { output: retry } : {},
      used: [{ provider: "claude", model: "m1" }],
      partial: false,
      keys: [`s${i}:1`],
    };
  });
  const encoded = Buffer.from(JSON.stringify(record)).toString("base64url");
  return `<!-- nibfin:usage -->\n${"x".repeat(padding)}\n<!-- usage-data:${encoded} -->`;
}

export interface UsageIssue {
  number: number;
  body: string;
}

export interface World {
  installs?: Array<[number, string]>;
  objects?: Record<number, Obj>;
  /** The repositories each installation covers; all it is asked about by default. */
  covered?: Record<number, string[]>;
  search?: Answer | Answer[];
  /** The answer to the search for manual Issues; none found by default. */
  manual?: Answer | Answer[];
  history?: Answer | Answer[];
  usage?: UsageIssue[];
  slug?: Answer;
  /** The answer given for the repositories an installation covers. */
  repositories?: Answer;
  /** The answer given instead of the usage listing. */
  listing?: Answer | Answer[];
  /**
   * What GitHub answers for `GET /repos/{owner}/{repo}`, by `owner/name`; 404 for one
   * not named. Keys are lower case, as GitHub ignores it.
   */
  reads?: Record<string, Answer>;
  /** Whether the request is out of room for a call whose path or query is given. */
  outOfRoom?: (what: string) => boolean;
}

/** GitHub's answer for a repository read, whose name is now `fullName`. */
export const nowNamed = (fullName: string, id = 1): Answer =>
  ok({ id, full_name: fullName, permissions: { push: true } });

export const everything = (): Obj => ({
  mine: { repos: ["ann/app"], hosts: ["box"] },
  hosts: [host()],
  projects: [{ repos: [{ name: "ann/app" }], latest: 3 }],
});

export const usageNode = ({ number, body }: UsageIssue) => ({
  number,
  title: `Issue ${number}`,
  url: `https://github.com/ann/app/issues/${number}`,
  createdAt: new Date(Date.parse("2026-12-01T00:00:00Z") + number * 60_000)
    .toISOString(),
  comments: {
    pageInfo: { hasNextPage: false, endCursor: "m" },
    nodes: [{
      id: `IC_${number}`,
      fullDatabaseId: String(3_000_000_000 + number),
      createdAt: "2026-12-10T00:00:00Z",
      updatedAt: "2026-12-10T00:00:00Z",
      author: { databaseId: bot },
    }],
  },
  body,
});

export function usageGraphql(
  world: World,
  query: string,
  variables: Record<string, unknown>,
) {
  const issues = world.usage ?? [];
  if (query.includes("nodes(ids:")) {
    const ids = variables.ids as string[];
    return {
      data: {
        nodes: ids.map((id) => {
          const found = issues.find(({ number }) => `IC_${number}` === id)!;
          return {
            id,
            url: `https://github.com/ann/app/issues/${found.number}#${id}`,
            updatedAt: "2026-12-10T00:00:00Z",
            body: found.body,
          };
        }),
      },
    };
  }
  const listed = issues.toSorted((a, b) => a.number - b.number);
  const after = variables.after;
  const at = typeof after === "string" ? Number(after.slice(1)) : 0;
  return {
    data: {
      repository: {
        issues: {
          pageInfo: { hasNextPage: at + 50 < listed.length, endCursor: `c${at + 50}` },
          nodes: listed.slice(at, at + 50).map(usageNode),
        },
      },
    },
  };
}

export const sequence = (reply: Answer | Answer[]) =>
  Array.isArray(reply) ? () => reply.length > 1 ? reply.shift()! : reply[0] : () => reply;

export async function started(world: World = {}) {
  const installs = world.installs ?? [[42, "ann"]];
  const objects = world.objects ?? { 42: everything() };
  const asked: Record<number, string[]> = {};
  const wired = Object.fromEntries(Object.entries(objects).map(([id, obj]) => {
    asked[Number(id)] = [];
    return [Number(id), objectOf(obj, asked[Number(id)])];
  }));
  const routes: Record<string, Reply | Reply[]> = {
    "GET /user/installations": installationsOf(...installs),
    "GET /app": world.slug ??
      ok({ slug: "nibfin", permissions: { issues: "write" }, events: [] }),
    "GET /users/nibfin%5Bbot%5D": ok({ id: bot, login: "nibfin[bot]" }),
  };
  for (const [id, login] of installs) {
    const names = world.covered?.[id] ??
      (login === "ann" ? ["ann/app", "ann/other"] : [`${login}/app`]);
    routes[`GET /user/installations/${id}/repositories`] =
      world.repositories ?? covers(...names);
  }
  const h = harness(routes, wired);
  h.deps.clock.now = now;
  const made: string[] = [];
  const answer = h.deps.fetch;
  const searches = sequence(world.search ?? search([]));
  const manuals = sequence(world.manual ?? search([]));
  const histories_ = sequence(world.history ?? histories([]));
  const listings = world.listing === undefined ? undefined : sequence(world.listing);
  h.deps.fetch = (input, init) => {
    const url = new URL(input as string);
    if (world.outOfRoom?.(url.pathname) === true) {
      throw new OutOfRoom();
    }
    if (url.pathname !== "/graphql") {
      made.push(`${init?.method ?? "GET"} ${url.pathname}`);
      const asked = /^\/repos\/([^/]+\/[^/]+)$/.exec(url.pathname)?.[1];
      if (asked === undefined) {
        return answer(input, init);
      }
      const read = world.reads?.[asked.toLowerCase()] ?? { status: 404 };
      const response = new Response(JSON.stringify(read.body ?? {}), {
        status: read.status,
      });
      // GitHub reaches another name by a redirect, which counts as a subrequest.
      const name = (read.body as { full_name?: string } | undefined)?.full_name;
      const moved = name !== undefined && name.toLowerCase() !== asked.toLowerCase();
      Object.defineProperty(response, "redirected", { value: moved });
      return Promise.resolve(response);
    }
    const sent = JSON.parse(init!.body as string) as {
      query: string;
      variables: Record<string, unknown>;
    };
    made.push("graphql");
    let reply: Answer;
    if (sent.query.includes("ISSUE_ADVANCED")) {
      reply = manuals();
    } else if (sent.query.includes("search(type: ISSUE")) {
      reply = searches();
    } else if (sent.query.includes("fragment history")) {
      reply = histories_();
    } else if (listings !== undefined && sent.query.includes("filterBy")) {
      reply = listings();
    } else {
      reply = ok(usageGraphql(world, sent.query, sent.variables));
    }
    return Promise.resolve(new Response(JSON.stringify(reply.body), {
      status: reply.status,
    }));
  };
  const { access } = await signedIn(h);
  return { h, access, asked, made };
}

export type Session = Awaited<ReturnType<typeof started>>;

export interface Action {
  kind: string;
  rank: number;
  repo?: string;
  account?: string;
  reason: string;
  draft: string;
}

export interface Next {
  actions: Action[];
  complete: boolean;
  unchecked: Array<{ repo?: string; account?: string; check: string; code: string }>;
  unreadable: Array<{ repo: string; message: string }>;
  nothing_to_do: boolean;
  more_may_exist: boolean;
  message?: string;
  next_cursor?: string;
  next?: string;
}

export async function tool(session: Pick<Session, "h" | "access">, args: object = {}) {
  const answer = await rpc(session.h, session.access,
    call("tools/call", { name: "next_steps", arguments: args }));
  const message = await answer.json() as {
    result?: {
      structuredContent: Next;
      content: Array<{ text: string }>;
      isError?: boolean;
    };
    error?: { message: string; data?: { code: string } };
  };
  return { status: answer.status, ...message };
}

export async function next(session: Session, args: object = {}): Promise<Next> {
  const { result } = await tool(session, args);
  assert.ok(!result!.isError, result!.content[0].text);
  assert.deepEqual(JSON.parse(result!.content[0].text), result!.structuredContent);
  return result!.structuredContent;
}

export async function refusal(session: Session, args: object = {}) {
  const { result } = await tool(session, args);
  assert.equal(result!.isError, true);
  return result!.content[0].text;
}

/** Every part of an answer, following its cursor. */
export async function parts(session: Session, args: object = {}): Promise<Next[]> {
  const all: Next[] = [];
  let cursor: string | undefined;
  do {
    const before = session.made.length;
    const part = await next(session, cursor === undefined ? args : { cursor });
    assert.ok(session.made.length - before < 50, "subrequests");
    all.push(part);
    cursor = part.next_cursor;
    assert.equal(part.complete, cursor === undefined && part.unchecked.length === 0);
    assert.ok(all.length < 20, "no progress");
  } while (cursor !== undefined);
  return all;
}

export const kinds = (found: Next) => found.actions.map((action) => action.kind);
export const checks = (found: Next) => found.unchecked.map(({ check }) => check);

/** Runs the tool itself, in a request that has already made `used` subrequests. */
export async function direct(session: Session, used: number, args: object = {}) {
  const context = {
    deps: session.h.deps,
    env: session.h.env as never,
    app: readConfig(session.h.env),
    origin: "https://w.example",
    count: { used },
    userId: 100,
  };
  const answer = await nextTool.run(context, "ghu_token", args) as
    { structuredContent: Next };
  return { found: answer.structuredContent, count: context.count };
}

/** What a `next_cursor` holds. */
export interface CursorFields {
  remaining: string[];
  clean: boolean;
  manual: string[];
  signals?: { repo: string; number: number; created: string | null };
}

export const fieldsOf = (cursor: string) =>
  JSON.parse(Buffer.from(cursor, "base64url").toString()) as CursorFields;
