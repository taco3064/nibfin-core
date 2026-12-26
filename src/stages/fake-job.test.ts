// Shared test support for the stages: a stateful fake Issue behind the fake GitHub
// API, fake stage dependencies and a Git workspace. It holds no tests of its own.
import { execFileSync } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { plainRunner } from "../agent/commands.ts";
import { makeTempDir } from "../agent/fake-cli.test.ts";
import type { RunAgentOptions } from "../agent/run.ts";
import type { RunUsage } from "../agent/index.ts";
import type { NibfinConfig } from "../config/index.ts";
import type { ActingClient } from "../github/index.ts";
import {
  type FakeGitHub,
  type FakeRequest,
  fakeActor,
  fakeGitHub,
  fakeToken,
  paged,
} from "../github/fake-github.test.ts";
import { issue as issueJson } from "../github/fixtures.test.ts";
import type { StageDeps, StageJob } from "./agent.ts";
import type { JobContext } from "./context.ts";
import { fakeTokens, workerRoute } from "./fake-worker.test.ts";
import { runScripted } from "./scripted.ts";
import { recordRunUsage } from "./usage.ts";

export interface FakeComment {
  id: number;
  userId: number;
  body: string;
  /** Body versions: 1 until an update changes the body (GitHub's edit history). */
  versions?: number;
  /** REST `updated_at`: set from `fakeTime()` on every create and update. */
  updatedAt?: string;
  /** REST `created_at`: set from `fakeTime()` when it is created. */
  createdAt?: string;
}

/** An Issue event as REST lists it, e.g. `unlabeled` for `pending`. */
export interface FakeEvent {
  event: string;
  created_at: string;
  label?: { name: string };
  id?: number;
  /** An `assigned` event's person assigned and who assigned them. */
  assignee?: { id: number };
  assigner?: { id: number };
}

/** An `assigned` event, made now: `assigner` assigned `assignee` (user ids). */
export function assigned(assignee: number, assigner: number): FakeEvent {
  return {
    event: "assigned",
    created_at: fakeTime(),
    assignee: { id: assignee },
    assigner: { id: assigner },
  };
}

let fakeSeconds = 0;

/**
 * The fake's clock: each call is one second after the previous one, so writes and
 * events made in order have increasing times.
 */
export function fakeTime(): string {
  fakeSeconds += 1;
  return new Date(Date.UTC(2026, 10, 27) + fakeSeconds * 1000).toISOString();
}

export interface FakeIssue {
  owner: string;
  repo: string;
  number: number;
  state: "open" | "closed";
  labels: string[];
  assignees: Array<{ id: number; login: string }>;
  title: string;
  body: string | null;
  /** The author's user id; without it the Issue has no author. */
  author?: number;
  comments: FakeComment[];
  /** Its events, oldest first; removing a label adds an `unlabeled` event. */
  events?: FakeEvent[];
}

export function fakeIssue(overrides: Partial<FakeIssue> = {}): FakeIssue {
  return {
    owner: "acme",
    repo: "app",
    number: 1,
    state: "open",
    labels: ["scope"],
    assignees: [{ id: 5, login: "taco" }],
    title: "Add the widget",
    body: "The widget must exist.",
    comments: [],
    ...overrides,
  };
}

const issueUrl = (issue: FakeIssue) =>
  `https://github.com/${issue.owner}/${issue.repo}/issues/${issue.number}`;

function commentJson(issue: FakeIssue, comment: FakeComment) {
  return {
    id: comment.id,
    user: { id: comment.userId, login: `user-${comment.userId}` },
    body: comment.body,
    html_url: `${issueUrl(issue)}#issuecomment-${comment.id}`,
    created_at: comment.createdAt ?? "2026-11-27T00:00:00.000Z",
    // Fake-only: GraphQL `userContentEdits.totalCount` for the Issue record.
    edits: (comment.versions ?? 1) === 1 ? 0 : comment.versions,
  };
}

function issueData(issue: FakeIssue, blockedBy: number) {
  return {
    ...issueJson(issue.number, {
      owner: issue.owner,
      repo: issue.repo,
      state: issue.state,
      labels: issue.labels,
      assignees: issue.assignees,
      totalBlockedBy: blockedBy,
    }),
    title: issue.title,
    body: issue.body,
    ...(issue.author === undefined ? {} : { user: { id: issue.author } }),
  };
}

export interface FakeIssues {
  github: FakeGitHub;
  main: FakeIssue;
  blockers: FakeIssue[];
  /** Comments written by the actor on the main Issue, by marker key. */
  marked(key: string): FakeComment[];
}

let nextCommentId = 1000;

/** Adds a comment to `issue` and the route that updates it in place. */
function addComment(github: FakeGitHub, issue: FakeIssue, userId: number, body: string) {
  const now = fakeTime();
  const comment: FakeComment & { versions: number } = {
    id: nextCommentId++,
    userId,
    body,
    versions: 1,
    updatedAt: now,
    createdAt: now,
  };
  issue.comments.push(comment);
  const path = `/repos/${issue.owner}/${issue.repo}/issues/comments/${comment.id}`;
  github.routes.set(`PATCH ${path}`, (request: FakeRequest) => {
    const next = (request.body as { body: string }).body;
    comment.versions += next === comment.body ? 0 : 1;
    comment.body = next;
    comment.updatedAt = fakeTime();
    return { data: commentJson(issue, comment) };
  });
  github.routes.set(`GET ${path}`, () => ({
    data: {
      ...commentJson(issue, comment),
      node_id: `IC_${comment.id}`,
      updated_at: comment.updatedAt,
    },
  }));
  return comment;
}

/**
 * Answers a GraphQL query on an Issue comment node (`IC_<id>`) of `issues`: its body
 * and `userContentEdits.totalCount` (0 for a comment never edited, else its versions).
 */
export function answerCommentQuery(issues: FakeIssue[], request: FakeRequest) {
  const { variables } = request.body as { variables: { id: string } };
  const id = Number(variables.id.slice("IC_".length));
  const comment = issues
    .flatMap((issue) => issue.comments)
    .find((candidate) => candidate.id === id);
  if (comment === undefined) {
    return { data: { data: { node: null } } };
  }
  const versions = comment.versions ?? 1;
  const totalCount = versions === 1 ? 0 : versions;
  return {
    data: { data: { node: { body: comment.body, userContentEdits: { totalCount } } } },
  };
}

/** Routes an Issue: itself, its Blocked by list, comments and labels. */
export function routeIssue(github: FakeGitHub, issue: FakeIssue, blockers: FakeIssue[]) {
  const base = `/repos/${issue.owner}/${issue.repo}/issues/${issue.number}`;
  const labelsJson = () => issue.labels.map((name) => ({ name }));
  github.routes.set(`GET ${base}`, () => ({ data: issueData(issue, blockers.length) }));
  github.routes.set(`GET ${base}/dependencies/blocked_by`, (request) =>
    paged(blockers.map((blocker) => issueData(blocker, 0)))(request),
  );
  github.routes.set(`GET ${base}/comments`, (request) =>
    paged(issue.comments.map((comment) => commentJson(issue, comment)))(request),
  );
  github.routes.set(`POST ${base}/comments`, (request) => {
    const { body } = request.body as { body: string };
    const comment = addComment(github, issue, fakeActor.id, body);
    return { status: 201, data: commentJson(issue, comment) };
  });
  github.routes.set(`GET ${base}/labels`, (request) => paged(labelsJson())(request));
  github.routes.set(`POST ${base}/labels`, (request) => {
    const { labels } = request.body as { labels: string[] };
    issue.labels.push(...labels.filter((label) => !issue.labels.includes(label)));
    return { data: labelsJson() };
  });
  for (const name of ["scope", "shaped", "delivered", "pause", "pending"]) {
    github.routes.set(`DELETE ${base}/labels/${name}`, () => {
      if (!issue.labels.includes(name)) {
        return { status: 404, data: { message: "Label does not exist" } };
      }
      issue.labels.splice(issue.labels.indexOf(name), 1);
      unlabel(issue, name);
      return { data: labelsJson() };
    });
  }
  github.routes.set(`GET ${base}/events`, (request) =>
    paged(issue.events ?? [])(request),
  );
}

/** Records that `label` was removed from `issue` now, as GitHub's events do. */
export function unlabel(issue: FakeIssue, label: string): void {
  issue.events ??= [];
  issue.events.push({
    event: "unlabeled",
    created_at: fakeTime(),
    label: { name: label },
  });
}

/** A fake GitHub holding `main` (acme/app#1) and the Issues it is blocked by. */
export function fakeIssues(main: FakeIssue, blockers: FakeIssue[] = []): FakeIssues {
  const github = fakeGitHub({
    "GET /repos/acme/app/pulls": paged([]),
    "GET /repos/acme/app": { data: { default_branch: "main", owner: { id: 5 } } },
    "GET /repos/acme/app/actions/runs": paged([], "workflow_runs"),
    "GET /installation/repositories": paged([], "repositories"),
  });
  routeIssue(github, main, blockers);
  for (const blocker of blockers) {
    routeIssue(github, blocker, []);
  }
  github.routes.set("POST /graphql", (request) =>
    answerCommentQuery([main, ...blockers], request),
  );
  return {
    github,
    main,
    blockers,
    marked: (key) =>
      main.comments.filter(
        (comment) =>
          comment.userId === fakeActor.id &&
          comment.body.startsWith(`<!-- nibfin:${key} -->`),
      ),
  };
}

/** Seeds a comment written by `userId` (the actor by default). */
export function seedComment(
  issues: FakeIssues,
  issue: FakeIssue,
  body: string,
  userId = fakeActor.id,
): FakeComment {
  return addComment(issues.github, issue, userId, body);
}

/** The version `<id>.<versions>` of a comment, as the stages compute it. */
export function commentVersion(comment: FakeComment): string {
  return `${comment.id}.${comment.versions ?? 1}`;
}

/** The current version of the main Issue's marked Shape comment. */
export function shapeVersion(issues: FakeIssues): string {
  return commentVersion(issues.marked("shape")[0]);
}

/** An owner edit of the main Issue's Shape: the body changes, a new version. */
export function editShape(issues: FakeIssues, text: string): void {
  const comment = issues.marked("shape")[0];
  comment.body = `<!-- nibfin:shape -->\n${text}`;
  comment.versions = (comment.versions ?? 1) + 1;
}

/**
 * A final message that is the JSON of `value`; the fake `runAgent` returns it as the
 * structured result too, as a CLI's structured output does.
 */
export function agentResult(value: unknown): string {
  return JSON.stringify(value, null, 2);
}

/** What every fake run used. */
export const fakeUsage: RunUsage = {
  models: [
    {
      model: "claude-test",
      uncachedInput: 10,
      cacheRead: 20,
      cacheWrite: 3,
      output: 4,
    },
  ],
  partial: false,
};

/** Records one run of `stage` in the usage comment of the main Issue. */
export async function recordFakeRun(github: FakeGitHub, stage: string): Promise<void> {
  const route = workerRoute({ stage });
  const job = {
    context: { repo: { owner: "acme", repo: "app" }, issue: 1, route },
    client: github.client,
    deps: { log: () => {} },
  } as unknown as StageJob;
  const run = { role: "pr-review", session: "s-1", turn: 1, provider: "claude" };
  await recordRunUsage(job, { ...run, usage: fakeUsage });
}

/** The row `recordFakeRun` of a review adds to the Token usage section. */
export const fakeReviewRow =
  "| Review | 1 | 10 | 20 | 3 | 4 | 0 | 0 | 0 | 0 | `claude` `claude-test` |";

/** The session id every fake run reports. */
export const fakeSession = "fake-session";

/** A final message parsed as JSON, or `undefined` when it is not JSON. */
function structuredOf(finalMessage: string): unknown {
  try {
    return JSON.parse(finalMessage) as unknown;
  } catch {
    return undefined;
  }
}

/** A run's final message with a structured result of its own, as a CLI returns it. */
export interface AgentReply {
  finalMessage: string;
  structured: unknown;
}

/** A reply whose final message holds only `notes` and whose result is `value`. */
export function agentReply(notes: string, value: unknown): AgentReply {
  return { finalMessage: notes, structured: value };
}

/**
 * One scripted agent run: its final message (read as the structured result too when
 * it is JSON), a reply, an error, or a function of the run.
 */
export type AgentStep =
  | string
  | AgentReply
  | Error
  | ((options: RunAgentOptions) => string | AgentReply | Promise<string | AgentReply>);

export interface FakeDeps {
  deps: StageDeps;
  logs: string[];
  runs: RunAgentOptions[];
  configReads: string[];
  toolPreparations: Array<{ tools: NibfinConfig["tools"]; cacheDir: string }>;
  skillReads: string[];
  /** Each wait of a scripted `delay`, in milliseconds; none really waits. */
  sleeps: number[];
}

export const fakePathEntries = ["/cache/node/22.15.0/bin"];

export function fakeDeps(steps: AgentStep[], config?: NibfinConfig): FakeDeps {
  const fake: Omit<FakeDeps, "deps"> = {
    logs: [],
    runs: [],
    configReads: [],
    toolPreparations: [],
    skillReads: [],
    sleeps: [],
  };
  const deps: StageDeps = {
    commands: plainRunner,
    runAgent: async (options) => {
      // Like runAgent: the hook runs right before the CLI would start, on a first run.
      if (options.resume === undefined) {
        await options.beforeStart?.();
      }
      fake.runs.push(options);
      const step = steps.shift();
      if (step === undefined) {
        throw new Error("No agent run was scripted");
      }
      if (step instanceof Error) {
        throw step;
      }
      const reply = typeof step === "function" ? await step(options) : step;
      const { finalMessage, structured } =
        typeof reply === "string"
          ? { finalMessage: reply, structured: structuredOf(reply) }
          : reply;
      const session = fakeSession;
      return { exitCode: 0, finalMessage, structured, session, usage: fakeUsage };
    },
    readNibfinConfig: (workspace) => {
      fake.configReads.push(workspace);
      const usual = { tools: { node: "22.15.0" }, skills: {}, models: {} };
      return Promise.resolve(config ?? usual);
    },
    resolveRoleSkill: (role) => {
      fake.skillReads.push(role);
      return Promise.resolve(`SKILL TEXT OF ${role}`);
    },
    readMeminfo: () => Promise.resolve("MemAvailable:   8388608 kB\n"),
    prepareTools: (tools, options) => {
      fake.toolPreparations.push({ tools, cacheDir: options.cacheDir });
      return Promise.resolve([...fakePathEntries]);
    },
    log: (line) => fake.logs.push(line),
    runScripted,
    sleep: (ms) => {
      fake.sleeps.push(ms);
      return Promise.resolve();
    },
  };
  return { ...fake, deps };
}

/** A Git repository with one commit, under the ignored `.test-tmp/`. */
export async function makeCommittedWorkspace(prefix: string): Promise<string> {
  const parent = await makeTempDir(prefix);
  const workspace = await mkdtemp(join(parent, "workspace-"));
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: workspace, stdio: "ignore" });
  git("init", "--quiet");
  git(
    "-c",
    "user.name=Nibfin Test",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "--quiet",
    "--allow-empty",
    "-m",
    "init",
  );
  return workspace;
}

export function jobContext(
  workspace: string,
  model?: string,
  provider: JobContext["provider"] = "claude",
): JobContext {
  return {
    repo: { owner: "acme", repo: "app" },
    issue: 1,
    provider,
    ...(model === undefined ? {} : { model }),
    token: fakeToken,
    agentHome: "/login/claude",
    workspace,
    toolCache: "/cache",
    route: workerRoute(),
    tokens: fakeTokens(fakeToken),
  };
}

/**
 * `client` whose Issue someone else closes right after a write whose body matches
 * `body`, for the reads that follow it.
 */
export function closedAfterWrite(
  client: ActingClient,
  target: { state: string },
  body: RegExp,
): ActingClient {
  const send = client.request as unknown as (...args: unknown[]) => Promise<unknown>;
  const request = async (route: unknown, parameters?: { body?: unknown }) => {
    const answer = await send(route, parameters);
    if (body.test(String(parameters?.body))) {
      target.state = "closed";
    }
    return answer;
  };
  return {
    ...client,
    request: Object.assign(request, client.request),
  };
}
