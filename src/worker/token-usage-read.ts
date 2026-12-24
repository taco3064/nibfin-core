// The token usage Core records on Issues (Proposal R6.36), read for the MCP usage tools
// (R14.25) with the signed-in user's own GitHub token. GraphQL lists the Issues and who
// wrote their comments without any body; only the bodies that can matter are then read,
// which keeps one request within the CPU time and the subrequests Cloudflare allows. A
// read that would pass them stops and answers where the client goes on from. Nothing
// read is kept (R2.12).
import { nibfinLabels } from "../github/labels.ts";
import {
  type Entry,
  parseUsageRecord,
  usageCommentKey,
} from "../stages/usage-record.ts";
import { call, type GitHubDeps, maxRetries, record, unavailable } from "./github.ts";
import { WorkerError } from "./http.ts";
import { answered, nodesOf } from "./issue-search.ts";
import { notFound } from "./repo-reads.ts";
import { type Subrequests, subrequestLimit } from "./subrequests.ts";

/** Issues in one page of the listing. */
const listPageSize = 50;
/** The pages of Issues one request lists, so 200 Issues. */
const maxListPages = 4;
/** The comment bodies asked for in one read. */
const bodyBatch = 10;
/**
 * The characters of comment bodies after which one request starts no further read of
 * them: with the pages of Issues, about half of the 10 ms of CPU Workers Free allows.
 */
const maxBodyChars = 256 * 1024;
/** The most comment URLs named for each reason a comment was skipped. */
export const maxSkippedUrls = 10;

const usageMarker = `<!-- nibfin:${usageCommentKey} -->`;
/** The marker of the closing comment of a delivered Issue (R3.31). */
const deliveredMarker = "<!-- nibfin:delivered -->";

const commentsFragment = `fragment page on IssueCommentConnection {
  pageInfo { hasNextPage endCursor }
  nodes { id fullDatabaseId createdAt updatedAt
    author { ... on User { databaseId } ... on Bot { databaseId } } }
}`;

// Creation order does not move while a client continues, so an Issue updated in the
// meantime keeps its place.
const listQuery = `query($owner: String!, $name: String!, $since: DateTime!,
  $after: String) {
  repository(owner: $owner, name: $name) {
    issues(first: ${listPageSize}, after: $after, states: [OPEN, CLOSED],
      filterBy: {since: $since}, orderBy: {field: CREATED_AT, direction: ASC}) {
      pageInfo { hasNextPage endCursor }
      nodes { number title url createdAt comments(first: 100) { ...page } }
    }
  }
}
${commentsFragment}`;

const commentsQuery = `query($owner: String!, $name: String!, $number: Int!,
  $after: String) {
  repository(owner: $owner, name: $name) {
    issue(number: $number) {
      number title url state labels(first: 100) { nodes { name } }
      comments(first: 100, after: $after) { ...page }
    }
  }
}
${commentsFragment}`;

const bodiesQuery = `query($ids: [ID!]!) {
  nodes(ids: $ids) { ... on IssueComment { id url updatedAt body } }
}`;

/** A comment as listed, without its body. */
interface Comment {
  id: string;
  order: number;
  createdAt: number;
  updatedAt: number;
  authorId: unknown;
}

interface Body {
  url: string;
  updatedAt: string;
  body: string;
}

interface Page {
  comments: Comment[];
  hasNext: boolean;
  end: string;
}

const noAnswer = () =>
  new WorkerError(502, "GITHUB_UNAVAILABLE", "GitHub returned no token usage");

const hasMoreComments = (issue: Record<string, unknown>) =>
  record(record(issue.comments).pageInfo).hasNextPage === true;

/** A page of a comment connection, oldest first. */
function pageOf(connection: unknown): Page {
  const { hasNextPage, endCursor } = record(record(connection).pageInfo);
  const comments = nodesOf(connection).map((node) => ({
    id: String(node.id),
    order: Number(node.fullDatabaseId),
    createdAt: Date.parse(String(node.createdAt)),
    updatedAt: Date.parse(String(node.updatedAt)),
    authorId: record(node.author).databaseId,
  }));
  comments.sort((a, b) => a.createdAt - b.createdAt || a.order - b.order);
  return { comments, hasNext: hasNextPage === true, end: String(endCursor) };
}

/**
 * What one request has used of its limits: the pages of Issues listed and the characters
 * of comment bodies read. The sources of several repositories share one.
 */
export interface Budget {
  pages: number;
  chars: number;
}

export const newBudget = (): Budget => ({ pages: 0, chars: 0 });

/** Whether `budget` leaves no room to start on another repository. */
export const budgetSpent = ({ pages, chars }: Budget) =>
  pages >= maxListPages || chars >= maxBodyChars;

/** Whether another read fits the request's subrequests, with all its retries. */
export const hasUsageRoom = (count: Subrequests) =>
  count.used <= subrequestLimit - (1 + maxRetries);

/** The user's GitHub reads of one repository, counted against the request's limits. */
export class UsageSource {
  readonly budget: Budget;
  readonly #deps: GitHubDeps;
  readonly #token: string;
  readonly #count: Subrequests;
  readonly #repo: { owner: string; name: string };

  /** `deps` counts its fetches in `count`. */
  constructor(
    deps: GitHubDeps,
    token: string,
    count: Subrequests,
    repo: string,
    budget: Budget = newBudget(),
  ) {
    const [owner, name] = repo.split("/");
    this.#deps = deps;
    this.#token = token;
    this.#count = count;
    this.#repo = { owner, name };
    this.budget = budget;
  }

  /** Whether another read fits, with all its retries. */
  room(): boolean {
    return hasUsageRoom(this.#count);
  }

  /** Whether the bodies read so far leave room for more of them. */
  spent(): boolean {
    return this.budget.chars >= maxBodyChars;
  }

  async #query(query: string, variables: object) {
    let body: unknown;
    try {
      body = (await call(this.#deps, {
        method: "POST",
        path: "/graphql",
        auth: this.#token,
        body: { query, variables },
        answered,
      })).data;
    } catch (error) {
      throw unavailable("Reading the token usage", error);
    }
    return { data: record(record(body).data), missing: "errors" in record(body) };
  }

  /** A page of the Issues updated at or after `since`, oldest created first. */
  async issues(since: string, after: string | null) {
    const variables = { ...this.#repo, since, after };
    const { data, missing } = await this.#query(listQuery, variables);
    if (missing || data.repository === null) {
      throw notFound();
    }
    const connection = record(record(data.repository).issues);
    if (!Array.isArray(connection.nodes)) {
      throw noAnswer();
    }
    const { hasNextPage, endCursor } = record(connection.pageInfo);
    return {
      issues: nodesOf(connection),
      hasNext: hasNextPage === true,
      end: String(endCursor),
    };
  }

  /** One Issue with a page of its comments; a pull request is not one. */
  async issue(number: number, after: string | null) {
    const variables = { ...this.#repo, number, after };
    const { data, missing } = await this.#query(commentsQuery, variables);
    const issue = record(record(data.repository).issue);
    if (missing || typeof issue.number !== "number") {
      throw notFound();
    }
    return { issue, page: pageOf(issue.comments) };
  }

  /**
   * Every comment of a listed Issue, reading the pages past its first; `undefined`
   * when they do not all fit this request.
   */
  async comments(issue: Record<string, unknown>): Promise<Comment[] | undefined> {
    let page = pageOf(issue.comments);
    const comments = [...page.comments];
    while (page.hasNext) {
      if (!this.room()) {
        return undefined;
      }
      page = (await this.issue(Number(issue.number), page.end)).page;
      comments.push(...page.comments);
    }
    return comments;
  }

  /** The bodies of `comments`; one deleted since it was listed is left out. */
  async bodies(comments: readonly Comment[]): Promise<Map<string, Body>> {
    const ids = comments.map((comment) => comment.id);
    const { data } = await this.#query(bodiesQuery, { ids });
    if (!Array.isArray(data.nodes)) {
      throw noAnswer();
    }
    const read = new Map<string, Body>();
    for (const node of nodesOf(data)) {
      const body = String(node.body);
      this.budget.chars += body.length;
      read.set(String(node.id), {
        url: String(node.url),
        updatedAt: String(node.updatedAt),
        body,
      });
    }
    return read;
  }
}

/** Comments that were not counted, with the first of their URLs. */
export interface Skipped {
  count: number;
  urls: string[];
}

export interface Skips {
  unreadable: Skipped;
  other_author: Skipped;
}

export const noSkips = (): Skips => ({
  unreadable: { count: 0, urls: [] },
  other_author: { count: 0, urls: [] },
});

function skip(skipped: Skipped, url: string): void {
  skipped.count += 1;
  if (skipped.urls.length < maxSkippedUrls) {
    skipped.urls.push(url);
  }
}

/** An Issue whose usage counts. */
export interface CountedIssue {
  number: number;
  title: string;
  url: string;
  entries: Entry[];
}

/**
 * Where a summary goes on: the listing page after `after`, past the Issue `number`
 * created at `created`.
 */
export interface Position {
  after: string | null;
  created: string | null;
  number: number;
}

/** An Issue being resolved: the comments still to read and what was found. */
interface Work {
  number: number;
  title: string;
  url: string;
  created: string;
  /** Nibfin's comments, oldest first, until its usage comment is found. */
  bot: Comment[];
  /** Other authors' comments updated in the period. */
  others: Comment[];
  usage?: Body;
  otherMarked: string[];
}

export interface Period {
  since: number;
  until: number;
}

const inPeriod = (time: number, { since, until }: Period) =>
  time >= since && time <= until;

const done = (work: Work) => work.bot.length === 0 && work.others.length === 0;

/**
 * An Issue's work: Core's usage comment is the oldest of Nibfin's marked ones, so its
 * comments are read oldest first, and no further than the last one updated in the
 * period. Without such a one no body of the Issue is read.
 */
function workOf(
  issue: Record<string, unknown>,
  comments: readonly Comment[],
  botId: number,
  period: Period,
): Work {
  const own = comments.filter((comment) => comment.authorId === botId);
  const last = own.findLastIndex((comment) => inPeriod(comment.updatedAt, period));
  return {
    number: Number(issue.number),
    title: String(issue.title),
    url: String(issue.url),
    created: String(issue.createdAt),
    bot: own.slice(0, last + 1),
    others: last < 0
      ? []
      : comments.filter((comment) =>
          comment.authorId !== botId && inPeriod(comment.updatedAt, period)),
    otherMarked: [],
  };
}

/** The next comments to read: the first of each Issue, then their seconds, and so on. */
function nextBatch(pending: readonly Work[]) {
  const picked: Array<{ work: Work; comment: Comment }> = [];
  const queues = pending.map((work) => ({ work, queue: [...work.bot, ...work.others] }));
  for (let depth = 0; ; depth += 1) {
    const at = queues.filter(({ queue }) => depth < queue.length);
    if (at.length === 0) {
      return picked;
    }
    for (const { work, queue } of at) {
      picked.push({ work, comment: queue[depth] });
      if (picked.length === bodyBatch) {
        return picked;
      }
    }
  }
}

function apply(work: Work, comment: Comment, body: Body | undefined): void {
  const marked = body?.body.startsWith(usageMarker) === true;
  if (work.bot[0] === comment) {
    work.bot.shift();
    if (marked) {
      work.usage = body;
      work.bot = [];
    }
  } else if (work.others[0] === comment) {
    work.others.shift();
    if (marked) {
      work.otherMarked.push(body.url);
    }
  }
}

/**
 * Reads bodies until the Issues of `chunk` are resolved; true when the request's limits
 * stop it first. With nothing passed yet (`passed`), the first Issue is finished past
 * the bytes' budget, so that every request gets further.
 */
async function resolve(
  source: UsageSource,
  chunk: Work[],
  passed: boolean,
): Promise<boolean> {
  for (;;) {
    const pending = chunk.filter((work) => !done(work));
    if (pending.length === 0) {
      return false;
    }
    const progressed = passed || done(chunk[0]);
    if (!source.room()) {
      // Others' comments only feed the skipped count; they never hold a request back.
      if (!progressed && chunk[0].bot.length === 0) {
        chunk[0].others = [];
        continue;
      }
      return true;
    }
    if (progressed && source.spent()) {
      return true;
    }
    // Past the budget only the Issue that must be finished is read.
    const batch = nextBatch(source.spent() ? [chunk[0]] : pending);
    const bodies = await source.bodies(batch.map(({ comment }) => comment));
    for (const { work, comment } of batch) {
      apply(work, comment, bodies.get(comment.id));
    }
  }
}

/** Adds a resolved Issue to what the request counted. */
function commit(
  work: Work,
  period: Period,
  issues: CountedIssue[],
  skipped: Skips,
): void {
  for (const url of work.otherMarked) {
    skip(skipped.other_author, url);
  }
  const { usage, number, title, url } = work;
  if (usage === undefined || !inPeriod(Date.parse(usage.updatedAt), period)) {
    return;
  }
  const entries = parseUsageRecord(usage.body);
  if (entries === undefined) {
    skip(skipped.unreadable, usage.url);
  } else {
    issues.push({ number, title, url, entries });
  }
}

/** Whether `issue` comes after the last one `position` has passed. */
export function isPast(
  issue: Record<string, unknown>,
  { created, number }: Pick<Position, "created" | "number">,
): boolean {
  if (created === null) {
    return true;
  }
  const time = Date.parse(String(issue.createdAt)) - Date.parse(created);
  return time > 0 || (time === 0 && Number(issue.number) > number);
}

/**
 * The usage of the Issues from `from` on whose usage comment by `botId` was last
 * updated in `period`, as far as one request reads; `next` when there is more.
 * `progressed` says that the request already got further, in another repository, so no
 * Issue is finished past the bytes' budget here.
 */
export async function readRepoUsage(
  source: UsageSource,
  botId: number,
  period: Period,
  from: Position,
  progressed = false,
): Promise<{ issues: CountedIssue[]; skipped: Skips; next?: Position }> {
  const issues: CountedIssue[] = [];
  const skipped = noSkips();
  const since = new Date(period.since).toISOString();
  let position = from;
  let passed = progressed;
  while (source.budget.pages < maxListPages && source.room()) {
    const listed = await source.issues(since, position.after);
    source.budget.pages += 1;
    const todo = listed.issues.filter((issue) => isPast(issue, position));
    for (let at = 0; at < todo.length;) {
      const chunk: Work[] = [];
      let reading = 0;
      let cut = false;
      while (at < todo.length && reading < bodyBatch && !cut) {
        // Further comment pages wait until the Issues before are resolved, so that
        // reading them never leaves those without a call for their bodies.
        if (chunk.length > 0 && hasMoreComments(todo[at])) {
          break;
        }
        const comments = await source.comments(todo[at]);
        if (comments === undefined) {
          cut = true;
        } else {
          const work = workOf(todo[at], comments, botId, period);
          reading += done(work) ? 0 : 1;
          chunk.push(work);
          at += 1;
        }
      }
      const stopped = await resolve(source, chunk, passed);
      for (const work of chunk) {
        if (!done(work)) {
          break;
        }
        commit(work, period, issues, skipped);
        position = { after: position.after, created: work.created, number: work.number };
        passed = true;
      }
      if (stopped || cut) {
        return { issues, skipped, next: position };
      }
    }
    if (!listed.hasNext) {
      return { issues, skipped };
    }
    position = { ...position, after: listed.end };
  }
  return { issues, skipped, next: position };
}

/** Where the reading of one Issue goes on, and what was found before there. */
export interface IssuePosition {
  after: string | null;
  usage: boolean;
  delivered: boolean;
}

export interface IssueRead {
  issue: { number: number; title: string; url: string; state: string };
  usage?: Body;
  delivered?: Body;
  skipped: Skips;
  next?: IssuePosition;
}

/** What one page of an Issue's comments holds; `undefined` when it does not fit. */
async function readPage(
  source: UsageSource,
  botId: number,
  comments: readonly Comment[],
  wanted: { usage: boolean; delivered: boolean },
) {
  let bot = comments.filter((comment) => comment.authorId === botId);
  const others = comments.filter((comment) => comment.authorId !== botId);
  const found: { usage?: Body; delivered?: Body; other: string[] } = { other: [] };
  const open = () => (wanted.usage && found.usage === undefined) ||
    (wanted.delivered && found.delivered === undefined);
  while ((bot.length > 0 && open()) || others.length > 0) {
    if (!source.room()) {
      return undefined;
    }
    const own = open() ? bot.slice(0, bodyBatch) : [];
    const rest = others.splice(0, bodyBatch - own.length);
    bot = bot.slice(own.length);
    const bodies = await source.bodies([...own, ...rest]);
    for (const comment of own) {
      const body = bodies.get(comment.id);
      // One kind may be read while only the other is still looked for.
      if (wanted.usage && body?.body.startsWith(usageMarker)) {
        found.usage ??= body;
      } else if (wanted.delivered && body?.body.startsWith(deliveredMarker)) {
        found.delivered ??= body;
      }
    }
    for (const comment of rest) {
      const body = bodies.get(comment.id);
      if (body?.body.startsWith(usageMarker)) {
        found.other.push(body.url);
      }
    }
  }
  return found;
}

/**
 * One Issue with `botId`'s usage comment and, for a delivered Issue, its closing
 * comment: the oldest of each, from the comment page `from` names on.
 */
export async function readOneUsage(
  source: UsageSource,
  botId: number,
  number: number,
  from: IssuePosition = { after: null, usage: false, delivered: false },
): Promise<IssueRead> {
  const first = await source.issue(number, from.after);
  const { issue } = first;
  let { page } = first;
  const delivered = nodesOf(issue.labels)
    .some((label) => label.name === nibfinLabels.delivered);
  const read: IssueRead = {
    issue: {
      number,
      title: String(issue.title),
      url: String(issue.url),
      state: String(issue.state),
    },
    skipped: noSkips(),
  };
  let position = from;
  for (;;) {
    const found = await readPage(source, botId, page.comments, {
      usage: !position.usage,
      delivered: delivered && !position.delivered,
    });
    if (found === undefined) {
      return { ...read, next: position };
    }
    read.usage ??= found.usage;
    read.delivered ??= found.delivered;
    for (const url of found.other) {
      skip(read.skipped.other_author, url);
    }
    if (!page.hasNext) {
      return read;
    }
    position = {
      after: page.end,
      usage: position.usage || found.usage !== undefined,
      delivered: position.delivered || found.delivered !== undefined,
    };
    if (!source.room() || source.spent()) {
      return { ...read, next: position };
    }
    page = (await source.issue(number, page.end)).page;
  }
}
