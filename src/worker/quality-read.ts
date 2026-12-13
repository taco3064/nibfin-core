// The GitHub reads behind the period metrics (`quality_metrics`, Proposal R14.31), made
// with the user's token. One GraphQL page holds 50 Issues with their label and reopen
// events; the REST events would take a call per Issue, more than a Workers request may
// make. A read the request's limits stop answers where the client goes on from. Nothing
// read is kept (R2.12).
import { nibfinLabels } from "../github/labels.ts";
import { hasRoom, rateLimited, type ScopeRepo } from "./delivered-read.ts";
import { call, CallFailed, type GitHubDeps, record, unavailable } from "./github.ts";
import { WorkerError } from "./http.ts";
import { answered, nodesOf } from "./issue-search.ts";
import type { Subrequests } from "./subrequests.ts";
import { isPast } from "./token-usage-read.ts";
import { type OpError, outOfRoom, unread } from "./view-errors.ts";

/** The pages of Issues one request reads, to stay within Workers Free CPU time. */
const maxPages = 4;

const query = `query($owner: String!, $name: String!, $after: String,
  $since: DateTime!) {
  repository(owner: $owner, name: $name) {
    issues(first: 50, after: $after, states: [OPEN, CLOSED], filterBy: {since: $since},
      orderBy: {field: CREATED_AT, direction: ASC}) {
      pageInfo { hasNextPage endCursor }
      nodes {
        number title url state createdAt closedAt
        labels(first: 100) { nodes { name } }
        pendingEvents: timelineItems(
          itemTypes: [LABELED_EVENT, UNLABELED_EVENT], first: 100) {
          pageInfo { hasNextPage }
          nodes {
            __typename
            ... on LabeledEvent { createdAt label { name } }
            ... on UnlabeledEvent { createdAt label { name } }
          }
        }
        reopens: timelineItems(
          itemTypes: [REOPENED_EVENT], since: $since, first: 100) {
          pageInfo { hasNextPage }
          nodes { ... on ReopenedEvent { createdAt } }
        }
      }
    }
  }
}`;

const pageCap: OpError = {
  code: "PAGE_CAP",
  message: "One request reads no more pages of Issues",
};
export const repositoryGone: OpError = {
  code: "NOT_FOUND",
  message: "A repository in scope was not found, or you cannot see it any more",
};

/** Where a read goes on: in repository `repo`, past the Issue `number`. */
export interface Position {
  repo: number;
  after: string | null;
  created: string | null;
  number: number;
}

/** An Issue as the metrics take it; times are in milliseconds since the epoch. */
export interface QualityIssue {
  repo: string;
  number: number;
  title: string;
  url: string;
  createdAt: number;
  /** When it was closed, while it is closed. */
  closedAt?: number;
  delivered: boolean;
  /**
   * The time its `pending` spells took up to its close, `null` without a spell;
   * `undefined` when not all its label events were read.
   */
  pendingMs?: number | null;
  /** The times it was reopened since the read's start. */
  reopenedAt: number[];
  /** Whether `reopenedAt` holds all of them. */
  reopensComplete: boolean;
}

/**
 * The time the `pending` spells of `events` took: each runs from its label to the
 * label's removal or `end`, whichever is first. `null` when none began before `end`.
 */
function pendingTime(events: Record<string, unknown>[], end: number): number | null {
  const changes = events
    .filter((event) => record(event.label).name === nibfinLabels.pending)
    .map((event) => ({
      at: Date.parse(String(event.createdAt)),
      added: event.__typename === "LabeledEvent",
    }))
    .sort((a, b) => a.at - b.at);
  let total: number | null = null;
  let opened: number | undefined;
  for (const { at, added } of changes) {
    if (added && at < end) {
      opened ??= at;
    } else if (!added && opened !== undefined) {
      total = (total ?? 0) + Math.min(at, end) - opened;
      opened = undefined;
    }
  }
  return opened === undefined ? total : (total ?? 0) + end - opened;
}

const cut = (connection: unknown) =>
  record(record(connection).pageInfo).hasNextPage === true;

function issueOf(node: Record<string, unknown>, repo: string): QualityIssue {
  const closedAt = node.state === "CLOSED"
    ? Date.parse(String(node.closedAt))
    : undefined;
  const delivered = closedAt !== undefined && nodesOf(node.labels)
    .some((label) => label.name === nibfinLabels.delivered);
  return {
    repo,
    number: Number(node.number),
    title: String(node.title),
    url: String(node.url),
    createdAt: Date.parse(String(node.createdAt)),
    closedAt,
    delivered,
    pendingMs: cut(node.pendingEvents) || closedAt === undefined
      ? undefined
      : pendingTime(nodesOf(node.pendingEvents), closedAt),
    reopenedAt: nodesOf(node.reopens)
      .map((event) => Date.parse(String(event.createdAt))),
    reopensComplete: !cut(node.reopens),
  };
}

/** Whether a GraphQL or REST body says a rate limit was reached. */
function saysRateLimit(body: unknown): boolean {
  const { errors } = record(body);
  return Array.isArray(errors) && errors.some((error) => {
    const { type, message } = record(error);
    return type === "RATE_LIMITED" || /rate limit/i.test(String(message));
  });
}

/**
 * A page of the Issues of `repo` updated since `since`, oldest created first, or why it
 * was not read; `undefined` when the repository is not shown.
 */
async function readPage(
  deps: GitHubDeps,
  token: string,
  repo: ScopeRepo,
  since: string,
  after: string | null,
) {
  const [owner, name] = repo.fullName.split("/");
  let limited = false;
  let body: unknown;
  try {
    body = (await call(deps, {
      method: "POST",
      path: "/graphql",
      auth: token,
      body: { query, variables: { owner, name, since, after } },
      // GraphQL tells a used up rate limit in a 200 body, which the failed call drops.
      answered: (answer) => {
        limited = saysRateLimit(answer);
        return answered(answer);
      },
    })).data;
  } catch (error) {
    if (!(error instanceof CallFailed)) {
      return { problem: unread(error) };
    }
    const problem = limited || /rate limit/i.test(error.message)
      ? rateLimited
      : unread(unavailable("Reading the Issues", error));
    return { problem };
  }
  const { repository } = record(record(body).data);
  if (repository === null) {
    return undefined;
  }
  const connection = record(record(repository).issues);
  if (!Array.isArray(connection.nodes)) {
    const message = "GitHub returned no Issues";
    return { problem: unread(new WorkerError(502, "GITHUB_UNAVAILABLE", message)) };
  }
  const { hasNextPage, endCursor } = record(connection.pageInfo);
  return {
    nodes: nodesOf(connection),
    hasNext: hasNextPage === true,
    end: String(endCursor),
  };
}

export interface QualityRead {
  issues: QualityIssue[];
  /** Why these may not be all the Issues; none when they are. */
  problems: OpError[];
  /** Where the next request goes on, when this one stopped early. */
  next?: Position;
}

/**
 * The Issues of `repos` updated at or after `since`, repository by repository in the
 * order of their ids, from `from` on, as far as one request reads. `deps` counts its
 * fetches in `count`.
 */
export async function readQuality(
  deps: GitHubDeps,
  token: string,
  count: Subrequests,
  repos: readonly ScopeRepo[],
  since: string,
  from?: Position,
): Promise<QualityRead> {
  const issues: QualityIssue[] = [];
  const problems = new Map<string, OpError>();
  const stopped = (problem: OpError, next: Position): QualityRead => {
    problems.set(problem.code, problem);
    return { issues, problems: [...problems.values()], next };
  };
  const todo = repos
    .filter((repo) => from === undefined || repo.id >= from.repo)
    .sort((a, b) => a.id - b.id);
  let pages = 0;
  for (const repo of todo) {
    let at: Position = from?.repo === repo.id
      ? from
      : { repo: repo.id, after: null, created: null, number: 0 };
    for (;;) {
      if (!hasRoom(count)) {
        return stopped(outOfRoom, at);
      }
      if (pages >= maxPages) {
        return stopped(pageCap, at);
      }
      const page = await readPage(deps, token, repo, since, at.after);
      pages += 1;
      if (page === undefined) {
        problems.set(repositoryGone.code, repositoryGone);
        break;
      }
      if (page.problem !== undefined) {
        return stopped(page.problem, at);
      }
      // A page shifted since the last request may repeat an Issue already counted.
      const fresh = page.nodes.filter((node) => isPast(node, at));
      for (const node of fresh) {
        issues.push(issueOf(node, repo.fullName));
        at = { ...at, created: String(node.createdAt), number: Number(node.number) };
      }
      if (!page.hasNext) {
        break;
      }
      at = { ...at, after: page.end };
    }
  }
  return { issues, problems: [...problems.values()] };
}
