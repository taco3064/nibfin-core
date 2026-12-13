// A GitHub that keeps the Issues, labels and dependencies `publish_plan` and
// `publish_apply` read and write, and the installation object that lists the caller's
// registrations. It holds no tests of its own.
import assert from "node:assert/strict";
import { appConfig } from "./fake-worker.test.ts";
import type { GitHubDeps } from "./github.ts";
import type { ToolContext } from "./mcp-tools.ts";
import type { RuleState } from "./proposal/index.ts";

export const token = "ghu_USER_TOKEN";
export const ann = 100;

export interface FakeIssue {
  repo: string;
  id: number;
  number: number;
  title: string;
  body: string;
  state: string;
  state_reason: string | null;
  labels: string[];
  assignees: string[];
  user: number;
  blockedBy: number[];
  pull?: boolean;
  /** The repository a transferred Issue now is in, where a read of it redirects. */
  movedTo?: string;
}

/** A failing answer of a call: how often, and after taking effect or not. */
interface Failure {
  status: number;
  times?: number;
  applied?: boolean;
}

/** A project as the installation object lists it. */
export interface FakeProject {
  id: string;
  latest: number;
  repos: Array<{ id: number }>;
}

export class FakePublishGitHub {
  issues: FakeIssue[] = [];
  /** GitHub's id of a repository, for those a test gives one. */
  repoIds: Record<string, number> = {};
  projects: FakeProject[] = [];
  /** The rules of every project's Proposal. */
  rules: Array<{ id: string; deleted: boolean }> = [];
  /** The code of a Proposal read that fails. */
  proposalFailure?: string;
  /** Whether the object refuses the token when asked about rules. */
  refusesRules = false;
  /** The repository ids and rule ids each call about rules asked for. */
  ruleCalls: Array<Array<{ repo: number; ids: string[] }>> = [];
  repos = new Set(["acme/app", "acme/web"]);
  readOnly = new Set<string>();
  uninstalled = new Set<string>();
  registered = ["Acme/App", "acme/web"];
  unassignable = new Set<string>();
  /** Issues search does not find yet, by number. */
  unindexed = new Set<number>();
  search: { incomplete?: boolean; total?: number; status?: number } = {};
  /** Issues the listing does not show yet, by number. */
  unlisted = new Set<number>();
  /** Deleted Issues, by number: a read of one answers 410. */
  deleted = new Set<number>();
  /** Numbers in use that answer 404, as one moved out of the user's reach. */
  hidden = new Set<number>();
  /** Whether the listing answers something else than a list. */
  badListing = false;
  /** Drops what GitHub would for a creator without push access. */
  dropAssignees = false;
  /** Leaves the blocker's blocking list without the Issue. */
  oneWay = false;
  fail: Record<string, Failure> = {};
  calls: string[] = [];
  objectCalls = 0;
  private next = 0;

  writes(): string[] {
    return this.calls.filter((call) => call.startsWith("POST "));
  }

  add(repo: string, fields: Partial<FakeIssue> = {}): FakeIssue {
    const number = ++this.next;
    const issue = {
      repo, number, id: 1000 + number, title: `issue ${number}`, body: "",
      state: "open", state_reason: null, labels: [], assignees: [], user: ann,
      blockedBy: [], ...fields,
    };
    this.issues.push(issue);
    return issue;
  }

  json(issue: FakeIssue) {
    const { repo, number, id, title, body, state, state_reason, pull } = issue;
    return {
      id, number, title, body, state, state_reason,
      html_url: `https://github.com/${repo}/issues/${number}`,
      labels: issue.labels.map((name) => ({ name })),
      assignees: issue.assignees.map((login) => ({ login })),
      user: { id: issue.user },
      ...(pull ? { pull_request: {} } : {}),
    };
  }

  readonly fetch = (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input as string);
    const method = init?.method ?? "GET";
    const key = `${method} ${decodeURIComponent(url.pathname)}`;
    this.calls.push(key);
    const body = init?.body === undefined
      ? {}
      : JSON.parse(init.body as string) as Record<string, unknown>;
    const failing = this.fail[key];
    if (failing !== undefined && (failing.times ?? Infinity) > 0) {
      failing.times = failing.times === undefined ? undefined : failing.times - 1;
      if (failing.applied === true) {
        this.answer(method, url, body);
      }
      return Promise.resolve(Response.json({}, { status: failing.status }));
    }
    const [status, data, headers] = this.answer(method, url, body);
    return Promise.resolve(status === 204
      ? new Response(null, { status })
      : Response.json(data, { status, headers }));
  };

  private answer(
    method: string,
    url: URL,
    body: Record<string, unknown>,
  ): [number, unknown, Record<string, string>?] {
    const path = decodeURIComponent(url.pathname);
    if (path === "/user") {
      return [200, { id: ann, login: "ann" }];
    }
    if (path === "/search/issues") {
      return this.found(url.searchParams.get("q")!);
    }
    const [, , owner, name, ...rest] = path.split("/");
    const repo = `${owner}/${name}`;
    if (!this.repos.has(repo)) {
      return [404, {}];
    }
    if (rest.length === 0) {
      const permissions = { push: !this.readOnly.has(repo) };
      const id = this.repoIds[repo];
      return [200, { id, full_name: repo, default_branch: "main", permissions }];
    }
    if (rest[0] === "installation") {
      return this.uninstalled.has(repo)
        ? [404, {}]
        : [200, { id: 42, app_slug: "nibfin" }];
    }
    if (rest[0] === "assignees") {
      return [this.unassignable.has(`${repo} ${rest[1]}`) ? 404 : 204, {}];
    }
    return this.issueRoute(method, repo, url, rest.slice(1), body);
  }

  private issueRoute(
    method: string,
    repo: string,
    url: URL,
    [number, ...rest]: string[],
    body: Record<string, unknown>,
  ): [number, unknown, Record<string, string>?] {
    const here = this.issues.filter((issue) => issue.repo === repo);
    if (number === undefined && method === "GET") {
      if (this.badListing) {
        return [200, {}];
      }
      const page = Number(url.searchParams.get("page") ?? 1);
      const creator = url.searchParams.get("creator");
      const mine = here.filter((issue) => this.shown(issue) &&
        !this.unlisted.has(issue.number) &&
        (creator === null || issue.user === ann)).reverse();
      const more = mine.length > page * 100;
      const headers = more ? { link: `<x>; rel="next"` } : undefined;
      const shown = mine.slice((page - 1) * 100, page * 100);
      return [200, shown.map((issue) => this.json(issue)), headers];
    }
    if (number === undefined) {
      const { title, body: text, assignees } = body as unknown as FakeIssue;
      const made = this.add(repo, {
        title, body: text, assignees: this.dropAssignees ? [] : assignees,
      });
      return [201, this.json(made)];
    }
    const issue = here.find((found) => found.number === Number(number));
    if (issue === undefined || this.hidden.has(issue.number)) {
      return [404, {}];
    }
    if (this.deleted.has(issue.number)) {
      return [410, {}];
    }
    const route = `${method} ${rest.join("/")}`;
    if (route === "GET ") {
      return [200, this.json({ ...issue, repo: issue.movedTo ?? repo })];
    }
    if (route === "POST labels") {
      issue.labels.push(...body.labels as string[]);
      return [200, []];
    }
    if (route === "GET dependencies/blocked_by") {
      return [200, this.issues.filter((other) => issue.blockedBy.includes(other.id))
        .map((other) => this.json(other))];
    }
    if (route === "GET dependencies/blocking") {
      const blocked = this.issues
        .filter((other) => other.blockedBy.includes(issue.id));
      return [200, (this.oneWay ? [] : blocked).map((other) => this.json(other))];
    }
    if (route === "POST dependencies/blocked_by") {
      if (issue.blockedBy.includes(body.issue_id as number)) {
        return [422, {}];
      }
      issue.blockedBy.push(body.issue_id as number);
      return [201, {}];
    }
    return [500, {}];
  }

  /** What the installation object answers on `path`. */
  async object(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname.replace(/^\/installations\/\d+/, "");
    assert.equal(path, "/repos");
    const repos = this.registered.map((repo) => ({ repo }));
    if (request.method === "GET") {
      return Response.json({ repos });
    }
    const { rules } = await request.json() as
      { rules: Array<{ repo: number; ids: string[] }> };
    this.ruleCalls.push(rules);
    if (this.refusesRules) {
      const refusal = { code: "USER_TOKEN_INVALID", message: "no" };
      return Response.json(refusal, { status: 401 });
    }
    const proposals = rules.map((asked) => this.ruleState(asked));
    return Response.json({ repos, proposals });
  }

  private ruleState({ repo, ids }: { repo: number; ids: string[] }): RuleState {
    if (this.proposalFailure !== undefined) {
      return { repo, failed: this.proposalFailure };
    }
    const project = this.projects
      .find((found) => found.repos.some(({ id }) => id === repo));
    if (project === undefined) {
      return { repo, unchecked: "project" };
    }
    if (project.latest === 0) {
      return { repo, unchecked: "version" };
    }
    const rules = this.rules.filter(({ id }) => ids.includes(id));
    return { repo, version: project.latest, rules };
  }

  /** Whether the Issue is still in the repository and in the user's reach. */
  private shown({ number, movedTo }: FakeIssue): boolean {
    return movedTo === undefined && !this.deleted.has(number) &&
      !this.hidden.has(number);
  }

  private found(query: string): [number, unknown] {
    if (this.search.status !== undefined) {
      return [this.search.status, {}];
    }
    const [, repo, field, phrase] =
      /^repo:(\S+) is:issue in:(body|title) "(.*)"$/.exec(query)!;
    const items = this.issues.filter((issue) => issue.repo === repo &&
      !issue.pull && this.shown(issue) && !this.unindexed.has(issue.number) &&
      issue[field as "body" | "title"].includes(phrase));
    return [200, {
      total_count: this.search.total ?? items.length,
      incomplete_results: this.search.incomplete ?? false,
      items: items.map((issue) => this.json(issue)),
    }];
  }
}

export function toolContext(github: FakePublishGitHub, used = 0): ToolContext {
  const deps: GitHubDeps = {
    fetch: github.fetch,
    wait: () => Promise.resolve(),
    now: () => 1_000_000,
  };
  const env = {
    QUEUE: {
      idFromName: (name: string) => name,
      get: () => ({
        fetch: (request: Request) => {
          github.objectCalls += 1;
          return github.object(request);
        },
      }),
    },
  } as unknown as ToolContext["env"];
  const origin = "https://w.example";
  return { deps, env, app: appConfig, origin, count: { used }, userId: 7 };
}
