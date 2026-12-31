// What the Dashboard's person, repo and host views show, for the MCP tools (Proposal
// R9.14, R14.3, R14.17): the Issues read from GitHub with the signed-in user's own
// token (R14.1), the state of each `pending` one, and the jobs and stations that the
// installation's `/status` shows that user (R2.13, R5.43, R5.60). The objects follow
// gh-nibfin's `status.schema.json` (R5.47). A part that cannot be read is answered with
// its error and never guessed. Nothing is stored (R2.12).
import { pendingCommentKey, repairCommentKey, scopeRequestCommentKey }
  from "../stages/repair-format.ts";
import { type Comment, exclusionState, repairStates } from "./exclusion.ts";
import { appSlug } from "./github-app.ts";
import { type UserInstallation, userInstallations, userOf } from "./github-user.ts";
import { call, type GitHubDeps, record, textOf, unavailable } from "./github.ts";
import {
  parseRecordCursor,
  recentOf,
  type RecordFilters,
  recordPage,
  summaryOf,
} from "./host-records.ts";
import { askInstallation } from "./installation-object.ts";
import { answered, nodesOf, notFoundOnly, readIssues, repoOf }
  from "./issue-search.ts";
import { withIssueStates } from "./issue-states.ts";
import { type JobOutcome, outcomeOf } from "./job-outcome.ts";
import { manualIssuesOf } from "./manual-issues.ts";
import { chosenInstallation, type ToolContext } from "./mcp-tools.ts";
import { type NibfinRepo, nibfinRepos, registeredIn } from "./nibfin-repos.ts";
import { sharesPlacesOf } from "./station-whole.ts";
import { counted, OutOfRoom, subrequestLimit } from "./subrequests.ts";
import { type OpError, outOfRoom, unread } from "./view-errors.ts";
import { newestResultJob } from "./view-issue.ts";

const pageSize = 50;
/** Pages of the person's Issues read: 100 Issues. */
export const maxPersonPages = 2;
/** Pages of a repository's open Issues read: 200 Issues. */
const maxRepoPages = 4;
/** `pending` Issues whose history one GraphQL call reads, and the calls of a view. */
const historyBatch = 10;
export const maxHistoryBatches = 2;
/** Installations whose status the person view asks. */
const maxStatusAsks = 3;
/**
 * The subrequests reserved for asking an installation's status: the call to its object
 * and what the object reads to identify the user, without retries (the installation,
 * the user, three pages of installations and the organization membership).
 */
export const statusCost = 7;

const fields = `fragment view on Issue {
  number title url createdAt
  repository { nameWithOwner viewerPermission }
  labels(first: 100) { nodes { name } }
  issueDependenciesSummary { totalBlockedBy }
  blockedBy(first: 20) {
    nodes { number title state url repository { nameWithOwner } }
  }
}`;

const repoQuery = `query($owner: String!, $name: String!, $first: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    nameWithOwner viewerPermission
    issues(first: $first, after: $after, states: [OPEN],
      orderBy: {field: CREATED_AT, direction: DESC}) {
      totalCount pageInfo { hasNextPage endCursor } nodes { ...view }
    }
  }
}
${fields}`;

export const personQuery = `query($first: Int!, $after: String, $search: String!) {
  search(type: ISSUE, query: $search, first: $first, after: $after) {
    issueCount pageInfo { hasNextPage endCursor } nodes { ...view }
  }
}
${fields}`;

export type Stage = "scope" | "shape" | "deliver" | "done" | null;

/** The stage the labels alone tell (R9.1, R9.19). */
function stageOf(labels: readonly string[]): Stage {
  const has = (name: string) => labels.includes(name);
  if (!has("scope")) {
    return has("request") ? "scope" : null;
  }
  return has("delivered") ? "done" : has("shaped") ? "deliver" : "shape";
}

interface Blocker {
  repo: string;
  number: number;
  title: string;
  state: string;
  url: string;
}

export interface IssueJob {
  stage: string;
  state: "done";
  result: string;
  host: string;
  startedAt: string;
  endedAt: string;
}

export interface ViewIssue {
  number: number;
  title: string;
  url: string;
  labels: string[];
  /** Told from the labels alone. */
  stage: Stage;
  pause: boolean;
  pending: boolean;
  pendingCommentError?: OpError;
  repair?: Repair;
  createdAt: string;
  blockedBy: Blocker[];
  /** Workflow runs are not read; Nibfin's jobs are under `jobs`. */
  runs: null;
  /** Every finished job, newest first; a view's answer gives only the newest. */
  jobs?: IssueJob[];
  jobsError?: OpError;
}

/** An Issue with what only the summary takes from it. */
export interface Listed {
  repo: string;
  permission: string | null;
  blockedByComplete: boolean;
  issue: ViewIssue;
  /** Null when the jobs were not read. */
  latestRun: "running" | JobOutcome | "none" | null;
  /** Null without a running or queued job, or when the jobs were not read. */
  nextJob: "running" | "queued" | "waiting" | null;
}

function listed(node: Record<string, unknown>): Listed {
  const labels = nodesOf(node.labels).map((label) => textOf(label.name));
  const names = labels.map((name) => name.toLowerCase());
  const blockedBy = nodesOf(node.blockedBy).map((blocker) => ({
    repo: repoOf(blocker),
    number: Number(blocker.number),
    title: textOf(blocker.title),
    state: textOf(blocker.state),
    url: textOf(blocker.url),
  }));
  const { viewerPermission } = record(node.repository);
  const { totalBlockedBy } = record(node.issueDependenciesSummary);
  return {
    repo: repoOf(node),
    permission: typeof viewerPermission === "string" ? viewerPermission : null,
    blockedByComplete: !(Number(totalBlockedBy) > blockedBy.length),
    latestRun: null,
    nextJob: null,
    issue: {
      number: Number(node.number),
      title: textOf(node.title),
      url: textOf(node.url),
      labels,
      stage: stageOf(names),
      pause: names.includes("pause"),
      pending: names.includes("pending"),
      createdAt: textOf(node.createdAt),
      blockedBy,
      runs: null,
    },
  };
}

/**
 * The Issues of up to `maxPages` pages of `query`. The first page failing refuses the
 * view; a later one failing leaves the list cut, with the reason.
 */
export async function issuePages(
  deps: GitHubDeps,
  token: string,
  query: string,
  variables: object,
  maxPages: number,
) {
  const nodes: Record<string, unknown>[] = [];
  const asked = (after: unknown) =>
    ({ query, variables: { ...variables, first: pageSize, after } });
  let page = await readIssues(deps, token, asked(undefined));
  const { repository } = page;
  nodes.push(...page.nodes);
  let issuesError: OpError | undefined;
  for (let read = 1; read < maxPages && page.hasNextPage; read += 1) {
    try {
      page = await readIssues(deps, token, asked(page.endCursor));
    } catch (error) {
      issuesError = unread(error);
      break;
    }
    nodes.push(...page.nodes);
  }
  // A pull request has none of the Issue fields.
  const issues = nodes.filter((node) => typeof node.number === "number").map(listed);
  return { issues, repository, truncated: page.hasNextPage, issuesError };
}

export interface Repair {
  state: "repairing" | "choose" | "act";
  reason: string;
  category?: string;
  done?: string;
  advice?: string;
  options?: object[];
  steps?: object[];
  bugReport?: object;
  record?: string;
}

function repairOf(view: Awaited<ReturnType<typeof exclusionState>>["view"]): Repair {
  const { category, done, advice, options, steps, bug_report: bugReport } = view;
  return {
    state: repairStates[view.state!],
    reason: view.reason,
    ...(category === "" ? {} : { category }),
    ...(done === "" ? {} : { done }),
    ...(advice === "" ? {} : { advice }),
    ...(options.length === 0
      ? {}
      : {
          options: options.map(({ issue_change: issueChange, ...option }) =>
            ({ ...option, issueChange })),
        }),
    ...(steps.length === 0 ? {} : { steps }),
    ...(bugReport === null ? {} : { bugReport }),
    ...(view.record === null ? {} : { record: view.record.url }),
  };
}

function historyRequest(batch: readonly Listed[]) {
  const variables: Record<string, string | number> = {};
  const declared: string[] = [];
  const asked = batch.map(({ repo, issue }, i) => {
    const [owner, name] = repo.split("/");
    variables[`owner${i}`] = owner;
    variables[`name${i}`] = name;
    variables[`number${i}`] = issue.number;
    declared.push(`$owner${i}: String!, $name${i}: String!, $number${i}: Int!`);
    return `i${i}: repository(owner: $owner${i}, name: $name${i}) {
      issue(number: $number${i}) { ...history }
    }`;
  });
  const query = `query(${declared.join(", ")}) {
    ${asked.join("\n")}
  }
  fragment history on Issue {
    comments(first: 100) {
      pageInfo { hasNextPage }
      nodes { fullDatabaseId url body createdAt updatedAt author { __typename login } }
    }
    timelineItems(itemTypes: [UNLABELED_EVENT], last: 50) {
      pageInfo { hasPreviousPage }
      nodes { ... on UnlabeledEvent { createdAt label { name } } }
    }
  }`;
  return { query, variables };
}

const tooLong: OpError = {
  code: "ISSUE_HISTORY_TOO_LONG",
  message: "The Issue's history is too long to read here; read it with `exclusion`",
};

/** Sets the state of a `pending` Issue from its history, or why it was not read. */
async function judge(
  { issue }: Listed,
  history: Record<string, unknown>,
  slug: string,
): Promise<void> {
  const { comments, timelineItems } = history;
  // A GraphQL author's login may or may not carry `[bot]`; a person is never a `Bot`.
  const logins = [slug, `${slug}[bot]`];
  const bots = new Set<number>();
  const read: Comment[] = nodesOf(comments).map((node) => {
    const author = record(node.author);
    const id = Number(node.fullDatabaseId);
    if (author.__typename === "Bot" && logins.includes(textOf(author.login))) {
      bots.add(id);
    }
    return {
      id,
      url: textOf(node.url),
      body: textOf(node.body),
      login: textOf(author.login),
      userId: 0,
      createdAt: textOf(node.createdAt),
      updatedAt: textOf(node.updatedAt),
    };
  });
  const unlabeled = nodesOf(timelineItems)
    .filter((event) => textOf(record(event.label).name).toLowerCase() === "pending")
    .map((event) => textOf(event.createdAt))
    .sort((a, b) => Date.parse(a) - Date.parse(b));
  const missing = [pendingCommentKey, scopeRequestCommentKey, repairCommentKey]
    .some((key) => !read.some((comment) =>
      bots.has(comment.id) && comment.body.startsWith(`<!-- nibfin:${key} -->`)));
  if (
    (record(record(comments).pageInfo).hasNextPage === true && missing) ||
    (record(record(timelineItems).pageInfo).hasPreviousPage === true &&
      unlabeled.length === 0)
  ) {
    issue.pendingCommentError = tooLong;
    return;
  }
  const { view } = await exclusionState({
    pending: true,
    comments: read,
    unlabeledAt: unlabeled.at(-1) ?? null,
    isNibfin: (comment) => bots.has(comment.id),
  });
  issue.repair = repairOf(view);
}

/** Reads the state of the `pending` Issues among `issues` (R9.52). */
export async function pendingStates(
  context: ToolContext,
  deps: GitHubDeps,
  token: string,
  issues: readonly Listed[],
): Promise<void> {
  const pending = issues.filter(({ issue }) => issue.pending);
  if (pending.length === 0) {
    return;
  }
  const failed = (items: readonly Listed[], error: OpError) => {
    for (const { issue } of items) {
      issue.pendingCommentError = error;
    }
  };
  let slug: string;
  try {
    slug = await appSlug(deps, context.app);
  } catch (error) {
    failed(pending, unread(error));
    return;
  }
  const most = historyBatch * maxHistoryBatches;
  failed(pending.slice(most), outOfRoom);
  for (let at = 0; at < Math.min(pending.length, most); at += historyBatch) {
    const batch = pending.slice(at, at + historyBatch);
    let body: unknown;
    try {
      const post = { method: "POST", path: "/graphql", auth: token, answered };
      body = (await call(deps, { ...post, body: historyRequest(batch) })).data;
    } catch (error) {
      failed(batch, error instanceof OutOfRoom
        ? outOfRoom
        : unread(unavailable("Reading the Issues' history", error)));
      continue;
    }
    const { data, errors } = record(body);
    for (const [i, item] of batch.entries()) {
      const history = record(record(data)[`i${i}`]).issue;
      if (typeof history !== "object" || history === null) {
        const message = errors !== undefined && notFoundOnly(errors)
          ? "There is no such Issue, or you cannot see it"
          : "GitHub returned no Issue history";
        failed([item], { code: "ISSUE_NOT_FOUND", message });
        continue;
      }
      await judge(item, record(history), slug);
    }
  }
}

export interface LiveJob {
  repo: string;
  issue?: number;
  sha?: string;
  stage: string;
  state: string;
  host?: string;
  online?: boolean;
  /** The station a job was sent to, which has no free place for it yet. */
  station?: string;
  waiting?: string;
}

export interface Finished {
  repo: string;
  issue?: number;
  sha?: string;
  stage: string;
  host: string;
  startedAt: number;
  endedAt: number;
  result: string;
}

interface Count {
  total: number;
  busy: number;
}

interface StatusHost {
  name: string;
  login: string;
  online: boolean;
  slots: Record<string, number>;
  verification: number;
  shared: Count;
  busy: number;
  /** The station's job limit over all installations; absent when not known. */
  jobLimit?: number;
  /** Whether it serves more than one installation; absent when not known. */
  sharesPlaces?: boolean;
}

/** The parts of an installation's `/status` that the views show. */
export interface Status {
  hosts: StatusHost[];
  shared: Count;
  verification: Count;
  queued: number;
  running: number;
  jobs: LiveJob[];
  records: Finished[];
  diagnostics: { repo: string; code: string; message: string }[];
}

/** The `/status` of installation `id` as the user may see it, or why not read. */
async function statusOf(
  { env, origin, count }: ToolContext,
  token: string,
  id: number,
): Promise<{ status: Status } | { error: OpError }> {
  if (count.used + statusCost > subrequestLimit) {
    return { error: outOfRoom };
  }
  count.used += statusCost;
  try {
    const status = await askInstallation(env, origin, id, token, "/status");
    return { status: status as Status };
  } catch (error) {
    return { error: unread(error) };
  }
}

const iso = (time: number) => new Date(time).toISOString();

const times = <T extends Finished>({ startedAt, endedAt, ...rest }: T) =>
  ({ ...rest, startedAt: iso(startedAt), endedAt: iso(endedAt) });

const sameRepo = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

const newestFirst = (records: readonly Finished[]) =>
  [...records].sort((a, b) => b.endedAt - a.endedAt);

/**
 * Gives an Issue its finished jobs and latest conclusion from `status`, and returns its
 * running and waiting jobs, which have no start time to show in `jobs`.
 */
function addJobs(item: Listed, status: Status): LiveJob[] {
  const own = (job: { repo: string; issue?: number }) =>
    sameRepo(job.repo, item.repo) && job.issue === item.issue.number;
  const records = newestFirst(status.records.filter(own));
  const live = status.jobs.filter(own);
  item.issue.jobs = records.map((job) => ({
    stage: job.stage,
    state: "done",
    result: job.result,
    host: job.host,
    startedAt: iso(job.startedAt),
    endedAt: iso(job.endedAt),
  }));
  const last = newestResultJob(records)?.result;
  const running = live.some((job) => job.state === "running");
  item.latestRun = running
    ? "running"
    : last === undefined ? "none" : outcomeOf(last);
  // Jobs come in arrival order, so the first queued one is the next to start.
  // `NEXT_EVENT` says that nothing blocks it; any other code is why it cannot start.
  const next = live.at(0);
  const queued = next?.waiting === "NEXT_EVENT" ? "queued" : "waiting";
  item.nextJob = running ? "running" : next === undefined ? null : queued;
  return live;
}

const installedOn = (reached: readonly UserInstallation[], repo: string) =>
  reached.find((item) => sameRepo(item.account.login, repo.split("/")[0]));

const notInstalled: OpError = {
  code: "NOT_INSTALLED",
  message: "The Nibfin App is not installed for the repository's owner",
};

/** The user's installations, or why they were not listed, read once for a view. */
async function installationsOf(
  deps: GitHubDeps,
  token: string,
): Promise<{ reached: UserInstallation[] } | { error: OpError }> {
  try {
    return { reached: await userInstallations(deps, token) };
  } catch (error) {
    return { error: unread(error) };
  }
}

/** The repositories the user uses Nibfin in (R9.16), or why the list was not read. */
async function nibfinReposOf(
  context: ToolContext,
  deps: GitHubDeps,
  token: string,
  listed: Awaited<ReturnType<typeof installationsOf>>,
): Promise<{ nibfinRepos: NibfinRepo[] | null; nibfinReposError?: OpError }> {
  const failed = (error: OpError) =>
    ({ nibfinRepos: null, nibfinReposError: error });
  if ("error" in listed) {
    return failed(listed.error);
  }
  try {
    return { nibfinRepos: await nibfinRepos(context, deps, token, listed.reached) };
  } catch (error) {
    return failed(unread(error));
  }
}

/**
 * The signed-in user's open `scope` or `request` Issues assigned to them (R9.14), and
 * apart from them the manual Issues only they can do (R14.38).
 */
export async function personView(context: ToolContext, token: string) {
  const deps = counted(context.deps, context.count);
  const { login } = await userOf(deps, token);
  const search = `is:issue is:open label:scope,request assignee:${login}`;
  const { issues, truncated, issuesError } =
    await issuePages(deps, token, personQuery, { search }, maxPersonPages);
  const byRepo = Map.groupBy(
    [...issues].sort((a, b) => a.issue.number - b.issue.number), ({ repo }) => repo);
  const repos = [...byRepo].sort(([a], [b]) =>
    a.toLowerCase().localeCompare(b.toLowerCase()));
  const ordered = repos.flatMap(([, items]) => items);
  await pendingStates(context, deps, token, ordered);
  const failed = (items: readonly Listed[], error: OpError) => {
    for (const { issue } of items) {
      issue.jobsError = error;
    }
  };
  const listedInstallations = await installationsOf(deps, token);
  let reached: UserInstallation[] | undefined;
  if ("error" in listedInstallations) {
    failed(ordered, listedInstallations.error);
  } else {
    reached = listedInstallations.reached;
  }
  const owned = new Map<number, Listed[]>();
  for (const [repo, items] of reached === undefined ? [] : repos) {
    const found = installedOn(reached!, repo);
    if (found === undefined) {
      failed(items, notInstalled);
    } else {
      owned.set(found.id, [...owned.get(found.id) ?? [], ...items]);
    }
  }
  const asked = [...owned].sort(([a, x], [b, y]) => y.length - x.length || a - b);
  const liveJobs: LiveJob[] = [];
  const statuses: Status[] = [];
  for (const [at, [id, items]] of asked.entries()) {
    const answer = at < maxStatusAsks
      ? await statusOf(context, token, id)
      : { error: outOfRoom };
    if ("error" in answer) {
      failed(items, answer.error);
      continue;
    }
    statuses.push(answer.status);
    liveJobs.push(...items.flatMap((item) => addJobs(item, answer.status)));
  }
  // Read after the rest, so that these take no room from it. The manual Issues come
  // last, as they are limited to the Nibfin repositories.
  const used = await nibfinReposOf(context, deps, token, listedInstallations);
  const manual = await manualIssuesOf(deps, token, login, used);
  return {
    ...used,
    ...manual,
    login,
    repos: repos.map(([repo, items]) => ({
      repo,
      issues: items.map(({ issue }) => issue),
      permission: items[0].permission,
    })),
    issues: ordered,
    liveJobs,
    statuses,
    truncated,
    issuesError,
  };
}

/** One repository's open Issues, dependencies and remotely known health (R9.3, R9.4). */
export async function repoView(context: ToolContext, token: string, asked: string) {
  const deps = counted(context.deps, context.count);
  const [owner, name] = asked.split("/");
  const { issues, repository, truncated, issuesError } =
    await issuePages(deps, token, repoQuery, { owner, name }, maxRepoPages);
  const repo = textOf(repository.nameWithOwner) || asked;
  const { viewerPermission } = repository;
  const ordered = [...issues].sort((a, b) => a.issue.number - b.issue.number);
  await pendingStates(context, deps, token, ordered);
  const listedInstallations = await installationsOf(deps, token);
  let answer: { status: Status } | { error: OpError };
  if ("error" in listedInstallations) {
    answer = listedInstallations;
  } else {
    const found = installedOn(listedInstallations.reached, repo);
    answer = found === undefined
      ? { error: notInstalled }
      : await statusOf(context, token, found.id);
  }
  const liveJobs: LiveJob[] = [];
  let last: ReturnType<typeof times<Finished>> | undefined;
  let queue;
  if ("error" in answer) {
    for (const { issue } of ordered) {
      issue.jobsError = answer.error;
    }
  } else {
    const { status } = answer;
    for (const item of ordered) {
      addJobs(item, status);
    }
    const here = (job: { repo: string }) => sameRepo(job.repo, repo);
    liveJobs.push(...status.jobs.filter(here));
    const record = newestFirst(status.records.filter(here)).at(0);
    last = record && times(record);
    queue = queueOf(status, liveJobs);
  }
  // Read last, so that it takes no room from the rest of the view.
  const used = await nibfinReposOf(context, deps, token, listedInstallations);
  return {
    ...used,
    repo,
    permission: typeof viewerPermission === "string" ? viewerPermission : null,
    issues: ordered,
    liveJobs,
    truncated,
    issuesError,
    lastJob: last,
    queue,
    error: "error" in answer ? answer.error : undefined,
  };
}

/** The counts of the visible hosts, with those of the jobs `jobs`. */
function queueOf({ hosts, shared, verification }: Status, jobs: readonly LiveJob[]) {
  const running = jobs.filter((job) => job.state === "running").length;
  return {
    queued: jobs.length - running,
    running,
    hostsOnline: hosts.filter((host) => host.online).length,
    hostsTotal: hosts.length,
    verification,
    shared,
    ...sharesPlacesOf(hosts),
  };
}

/** A record with the address of its Issue, where Nibfin's comment gives a failure. */
function answeredRecord<T extends Finished>(record: T) {
  const { repo, issue } = record;
  return {
    ...times(record),
    ...(issue === undefined
      ? {}
      : { issueUrl: `https://github.com/${repo}/issues/${issue}` }),
  };
}

/**
 * One installation's stations, queue and 24 h records, as `status.WorkerReport` with
 * additions: of the records, their counts, the newest ones and a page of those
 * `asked` matches.
 */
export async function hostsView(
  context: ToolContext,
  token: string,
  org: string | undefined,
  asked: RecordFilters & { cursor?: string } = {},
) {
  // A cursor that cannot be one is refused before anything is read.
  const cursor =
    asked.cursor === undefined ? undefined : parseRecordCursor(asked.cursor);
  const deps = counted(context.deps, context.count);
  const shown = await chosenInstallation({ ...context, deps }, token, org);
  const { id, account } = shown;
  const answer = await statusOf(context, token, id);
  const head = {
    url: context.origin,
    installation: id,
    owner: account.login,
    ownerType: account.type,
  };
  let registrations: {
    repos: { repo: string; worker: string }[] | null;
    reposError?: OpError;
  };
  try {
    const [held] = await registeredIn(context, deps, token, [shown]);
    const repos = (held?.repos ?? [])
      .map((repo) => ({ repo, worker: context.origin }));
    registrations = { repos };
  } catch (error) {
    registrations = { repos: null, reposError: unread(error) };
  }
  if ("error" in answer) {
    return { ...head, statusError: answer.error, ...registrations };
  }
  const { status } = answer;
  const recent = recentOf(status.records);
  const page = recordPage(status.records, asked, cursor);
  // Read last, so that it takes no room from the rest of the view. The recent records
  // go first, so that their Issues are read before those of an older page.
  const read = await withIssueStates(deps, token, [...recent, ...page.records]);
  return {
    ...head,
    queue: {
      ...queueOf(status, status.jobs),
      queued: status.queued,
      running: status.running,
    },
    hosts: status.hosts,
    jobs: status.jobs,
    summary: summaryOf(status.records),
    recent: read.slice(0, recent.length).map(answeredRecord),
    records: read.slice(recent.length).map(answeredRecord),
    recordsTotal: page.recordsTotal,
    ...(page.next === undefined ? {} : { next: page.next }),
    diagnostics: status.diagnostics,
    ...registrations,
  };
}
