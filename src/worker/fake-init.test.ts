// A GitHub that keeps the state `init` reads and writes of one repository, and the
// installation object that runs it over fakes. It holds no tests of its own.
import {
  appConfig,
  FakeState,
  fakeSockets,
  installationId,
  ownerId,
} from "./fake-worker.test.ts";
import type { GitHubDeps } from "./github.ts";
import { failure } from "./http.ts";
import { installationState } from "./removal.ts";
import { route } from "./routes.ts";
import { Service } from "./service.ts";

export const token = "ghu_USER_TOKEN";
export const cleanup = "nibfin-maint/remove-workflows";
export const workflow = (name: string) => `.github/workflows/nibfin-${name}.yml`;

interface Pull {
  number: number;
  head: string;
}

/** A failing answer of `METHOD path`: how often, and after taking effect or not. */
interface Failure {
  status: number;
  times?: number;
  applied?: boolean;
  /** Takes effect on this failing call only. */
  lastApplied?: number;
  body?: unknown;
}

export type Ruleset = Record<string, unknown> & {
  rules?: Array<Record<string, unknown>>;
};

export interface FakeWorkflow {
  id: number;
  name: string;
  file: string;
  /** The file's text; without one it runs on every pull request. */
  text?: string;
  state?: string;
  /** The job names of its latest pull request run; without any it never ran. */
  jobs?: string[];
  app?: number;
}

/** A repository ruleset that provides all of what `init` wants. */
export const fullRuleset = (): Ruleset => ({
  name: "main rules",
  target: "branch",
  enforcement: "active",
  source_type: "Repository",
  bypass_actors: [],
  conditions: { ref_name: { include: ["~DEFAULT_BRANCH"], exclude: [] } },
  rules: [
    {
      type: "pull_request",
      parameters: {
        dismiss_stale_reviews_on_push: true,
        required_review_thread_resolution: true,
      },
    },
    { type: "non_fast_forward" },
    { type: "deletion" },
  ],
});

export class FakeGitHub {
  repo = "acme/app";
  admin = true;
  push = true;
  login = "acme";
  installed: number | undefined = installationId;
  workflows = "write";
  administration = "write";
  settings: Record<string, unknown> = {
    pull_request_creation_policy: "collaborators_only",
    delete_branch_on_merge: false,
    allow_rebase_merge: true,
    allow_squash_merge: false,
    allow_merge_commit: false,
    visibility: "public",
  };

  /** Fields its repository `GET` reports with these values instead of the stored ones. */
  staleRead: Record<string, unknown> = {};
  /** Fields its repository `PATCH` accepts but does not store. */
  ignoredWrites: string[] = [];
  /** Fields its repository `PATCH` answer leaves out. */
  omittedInAnswer: string[] = [];
  /** The bodies of the repository `PATCH` requests. */
  patches: Array<Record<string, unknown>> = [];

  rulesets = new Map<number, Ruleset>([[7, fullRuleset()]]);
  /** The default branch's classic protection of required status checks. */
  protection: Record<string, unknown> | undefined;
  /** Text files by path, or the raw contents answer. */
  files: Record<string, string | object> = {};
  actions: FakeWorkflow[] = [];
  labels: string[] = [];
  commits = new Map<string, { files: string[]; parents: string[] }>(
    [["c0", { files: ["README.md"], parents: [] }]]);

  refs = new Map([["main", "c0"]]);
  trees = new Map<string, string[]>();
  pulls: Pull[] = [];
  fail: Record<string, Failure> = {};
  calls: string[] = [];
  private made = 0;

  writes(): string[] {
    return this.calls.filter(
      (call) => !call.startsWith("GET ") && call.includes(" /repos/"));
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
      const seen = this.calls.filter((call) => call === key).length;
      if (failing.applied === true || failing.lastApplied === seen) {
        this.answer(method, url, body);
      }
      const answer = { status: failing.status };
      return Promise.resolve(Response.json(failing.body ?? {}, answer));
    }
    const [status, data] = this.answer(method, url, body);
    return Promise.resolve(Response.json(data, { status }));
  };

  private answer(
    method: string,
    url: URL,
    body: Record<string, unknown>,
  ): [number, unknown] {
    const path = decodeURIComponent(url.pathname);
    const base = `/repos/${this.repo}`;
    if (path === "/user") {
      return [200, { id: ownerId, login: this.login }];
    }
    if (path === "/user/installations") {
      return [200, { installations: [{ id: installationId }] }];
    }
    if (path === `/app/installations/${installationId}`) {
      const account = { id: ownerId, login: "acme", type: "User" };
      const permissions =
        { workflows: this.workflows, administration: this.administration };
      return [200, { account, permissions, html_url: "https://github.com/settings/x" }];
    }
    if (path === "/app") {
      return [200, { slug: "nibfin-acme" }];
    }
    if (path.endsWith("/installation")) {
      return this.installed === undefined
        ? [404, {}]
        : [200, { id: this.installed, app_slug: "nibfin-acme" }];
    }
    if (path.toLowerCase() === base.toLowerCase()) {
      if (method === "PATCH") {
        const sent = body;
        this.patches.push(sent);
        for (const [key, value] of Object.entries(sent)) {
          if (!this.ignoredWrites.includes(key)) {
            this.settings[key] = value;
          }
        }
        const answer: Record<string, unknown> = { ...this.settings };
        for (const key of this.omittedInAnswer) {
          delete answer[key];
        }
        return [200, answer];
      }
      const permissions = { push: this.push, admin: this.admin };
      const repo = { full_name: this.repo, default_branch: "main", permissions };
      return [200, { ...repo, ...this.settings, ...this.staleRead }];
    }
    return this.inRepo(method, path.slice(base.length), url, body);
  }

  private inRepo(
    method: string,
    path: string,
    url: URL,
    body: Record<string, unknown>,
  ): [number, unknown] {
    const route = `${method} ${path}`;
    if (route === "GET /labels") {
      const page = Number(url.searchParams.get("page"));
      const found = this.labels.slice((page - 1) * 100, page * 100);
      return [200, found.map((name) => ({ name }))];
    }
    if (route === "POST /labels") {
      const name = body.name as string;
      if (this.labels.some((label) => label.toLowerCase() === name.toLowerCase())) {
        return [422, {}];
      }
      this.labels.push(name);
      return [201, {}];
    }
    if (method === "PATCH" && path.startsWith("/labels/")) {
      const at = this.labels.indexOf(path.slice("/labels/".length));
      this.labels[at] = body.new_name as string;
      return [200, {}];
    }
    const checks = "/branches/main/protection/required_status_checks";
    if (path === checks) {
      if (this.protection === undefined) {
        return [404, {}];
      }
      if (method === "PATCH") {
        Object.assign(this.protection, body);
      }
      return [200, this.protection];
    }
    if (method === "GET" && path.startsWith("/actions/")) {
      return this.inActions(path, url);
    }
    if (method === "GET" && path.startsWith("/check-runs/")) {
      const run = Math.floor(Number(path.slice("/check-runs/".length)) / 1000);
      const { app } = this.actions.find((workflow) => workflow.id === run)!;
      return [200, { app: app === undefined ? {} : { id: app } }];
    }
    if (method === "GET" && path.startsWith("/contents/") &&
      path !== "/contents/.github/workflows") {
      const found = this.files[path.slice("/contents/".length)];
      if (found === undefined) {
        return [404, {}];
      }
      if (typeof found !== "string") {
        return [200, found];
      }
      const content = Buffer.from(found).toString("base64");
      return [200, { type: "file", encoding: "base64", content }];
    }
    if (route === "GET /contents/.github/workflows") {
      const ref = url.searchParams.get("ref")!;
      const files = this.commits.get(this.refs.get(ref) ?? ref)!.files
        .filter((file) => file.startsWith(".github/workflows/"));
      const found = files.map((file) => ({ path: file }));
      return files.length === 0 ? [404, {}] : [200, found];
    }
    if (method === "GET" && path.startsWith("/git/ref/heads/")) {
      const sha = this.refs.get(path.slice("/git/ref/heads/".length));
      return sha === undefined ? [404, {}] : [200, { object: { sha } }];
    }
    if (method === "GET" && path.startsWith("/git/commits/")) {
      const sha = path.slice("/git/commits/".length);
      const { parents } = this.commits.get(sha)!;
      const tree = { sha: `tree-${sha}` };
      return [200, { tree, parents: parents.map((parent) => ({ sha: parent })) }];
    }
    if (route === "POST /git/trees") {
      const from = this.commits.get((body.base_tree as string).slice("tree-".length))!;
      const gone = (body.tree as Array<{ path: string; sha: null }>)
        .map((entry) => entry.path);
      const sha = `t${++this.made}`;
      this.trees.set(sha, from.files.filter((file) => !gone.includes(file)));
      return [201, { sha }];
    }
    if (route === "POST /git/commits") {
      const sha = `c${++this.made}`;
      const files = this.trees.get(body.tree as string)!;
      this.commits.set(sha, { files, parents: body.parents as string[] });
      return [201, { sha }];
    }
    if (route === "POST /git/refs") {
      const branch = (body.ref as string).slice("refs/heads/".length);
      if (this.refs.has(branch)) {
        return [422, {}];
      }
      this.refs.set(branch, body.sha as string);
      return [201, {}];
    }
    if (method === "PATCH" && path.startsWith("/git/refs/heads/")) {
      this.refs.set(path.slice("/git/refs/heads/".length), body.sha as string);
      return [200, {}];
    }
    if (route === "GET /pulls") {
      const head = url.searchParams.get("head")!.split(":")[1];
      return [200, this.pulls.filter((pull) => pull.head === head).map(({ number }) =>
        ({ number, html_url: `https://github.com/${this.repo}/pull/${number}` }))];
    }
    if (route === "POST /pulls") {
      this.pulls.push({ number: 10 + this.pulls.length, head: body.head as string });
      return [201, {}];
    }
    return this.inRules(method, path, url, body);
  }

  private inRules(
    method: string,
    path: string,
    url: URL,
    body: Record<string, unknown>,
  ): [number, unknown] {
    if (method === "GET" && path === "/rules/branches/main") {
      const rules = [...this.rulesets].flatMap(([id, ruleset]) =>
        (ruleset.enforcement === "active" ? ruleset.rules ?? [] : []).map((rule) =>
          ({ ...rule, ruleset_id: id, ruleset_source_type: ruleset.source_type })));
      const page = Number(url.searchParams.get("page"));
      return [200, rules.slice((page - 1) * 100, page * 100)];
    }
    if (method === "POST" && path === "/rulesets") {
      if ([...this.rulesets.values()].some(({ name }) => name === body.name)) {
        return [422, { message: "Validation Failed" }];
      }
      const id = 900 + this.rulesets.size;
      this.rulesets.set(id, { ...body, source_type: "Repository" });
      return [201, { id }];
    }
    const id = Number(/^\/rulesets\/(\d+)$/.exec(path)?.[1]);
    const found = this.rulesets.get(id);
    if (found !== undefined && method === "GET") {
      return [200, found];
    }
    if (found !== undefined && method === "PUT") {
      this.rulesets.set(id, { ...body, source_type: found.source_type });
      return [200, {}];
    }
    return [500, {}];
  }

  /** A workflow's run has its id, and its jobs ids of a thousand times that and on. */
  private inActions(path: string, url: URL): [number, unknown] {
    const page = Number(url.searchParams.get("page"));
    const paged = <T>(items: T[]) => items.slice((page - 1) * 100, page * 100);
    if (path === "/actions/workflows") {
      const workflows = paged(this.actions).map(({ id, name, file, state }) => ({
        id, name, path: `.github/workflows/${file}`, state: state ?? "active",
      }));
      return [200, { total_count: this.actions.length, workflows }];
    }
    const [, kind, id] = /^\/actions\/(workflows|runs)\/(\d+)\//.exec(path)!;
    const { jobs } = this.actions.find((workflow) => workflow.id === Number(id))!;
    if (kind === "workflows") {
      return [200, { workflow_runs: jobs === undefined ? [] : [{ id: Number(id) }] }];
    }
    const named = jobs!.map((name, at) => ({ id: Number(id) * 1000 + at, name }));
    return [200, { total_count: named.length, jobs: paged(named) }];
  }

  /** Adds workflows, with their files, and makes the repository wait for CI. */
  withCi(...workflows: FakeWorkflow[]): this {
    this.files[".nibfin/settings.json"] = '{"waitForCi": true}';
    this.actions.push(...workflows);
    for (const { file, text } of workflows) {
      this.files[`.github/workflows/${file}`] = text ?? "on: pull_request\n";
    }
    return this;
  }

  /** A repository as GitHub creates one: every setting differs and no ruleset. */
  unprotected(): this {
    Object.assign(this.settings, {
      pull_request_creation_policy: "all",
      delete_branch_on_merge: true,
      allow_squash_merge: true,
      allow_merge_commit: true,
    });
    this.rulesets.clear();
    return this;
  }

  /** Leaves old workflow files on the default branch. */
  withOldWorkflows(): this {
    this.commits.get("c0")!.files.push(workflow("issue"), workflow("job"));
    return this;
  }
}

export interface Body {
  state?: string;
  code?: string;
  message?: string;
  hash?: string;
  used?: number;
  stations?: number;
  discovery?: string;
  upToDate?: Array<{ source: string; name: string; strict: boolean }>;
  registered?: boolean;
  labels?: string[];
  cleanupPr?: string;
  install?: { url: string };
  install_url?: string;
  notes?: string[];
  plan?: Body;
  visibility?: string;
  pullRequestCreation?: string;
  deleteBranchOnMerge?: boolean | string;
  mergeMethods?: string[];
  ruleset?: Record<string, unknown>;
  manual?: { url: string; instruction: string };
  steps?: Array<{
    id: string;
    action?: string;
    current?: string;
    detail?: string;
    target?: string;
    next?: string;
    state?: string;
    problem?: string;
    noChange?: boolean;
    done?: boolean;
    confirmed?: boolean;
  }>;
}

export function installationObject(github = new FakeGitHub()) {
  const state = new FakeState();
  const waits: number[] = [];
  const deps: GitHubDeps = {
    fetch: github.fetch,
    wait: (seconds) => {
      waits.push(seconds);
      return Promise.resolve();
    },
    now: () => 1_000_000,
  };
  const installation = installationState(state);
  const service = new Service(installation, appConfig, deps, fakeSockets());
  const handle = async (request: Request): Promise<Response> => {
    try {
      return await route(service, request);
    } catch (error) {
      return failure(error);
    }
  };
  /** One `init` request, as the entry forwards it with `used` subrequests made. */
  const init = async (
    step: string,
    { hash, discovery, used = "1", repo = github.repo, raw }: {
      hash?: string;
      discovery?: string;
      used?: string | null;
      repo?: string;
      /** The body as sent, instead of one of `hash` and `discovery`. */
      raw?: string;
    } = {},
  ) => {
    const sent = hash === undefined && discovery === undefined
      ? raw
      : JSON.stringify({ hash, discovery });
    const headers = new Headers({ authorization: `Bearer ${token}` });
    if (used !== null) {
      headers.set("nibfin-subrequests-used", used);
    }
    const url = `https://w.example/installations/${installationId}` +
      `/repos/${repo}/init/${step}`;
    const answer = await handle(new Request(url, {
      method: "POST",
      headers,
      body: sent,
    }));
    await state.idle();
    const count = Number(answer.headers.get("nibfin-subrequests-used"));
    return { status: answer.status, count, body: await answer.json() as Body };
  };
  /** A plan and the apply that confirms it. */
  const run = async () => {
    const plan = await init("plan");
    return { plan, apply: await init("apply", { hash: plan.body.hash }) };
  };
  return { github, state, deps, waits, handle, init, run, storage: installation.storage };
}
