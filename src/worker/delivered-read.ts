// The GitHub reads behind the delivered trend (`view_delivered`), made with the user's
// token: the repositories an installation covers that the user can see, and the Issues
// closed with `delivered` in a period.
import { nibfinLabels } from "../github/labels.ts";
import {
  type Answer,
  call,
  CallFailed,
  type GitHubDeps,
  maxRetries,
  perPage,
  record,
  textOf,
  unavailable,
} from "./github.ts";
import { maxInstallationPages } from "./github-user.ts";
import { WorkerError } from "./http.ts";
import { type OpError, outOfRoom, unread } from "./view-errors.ts";
import { type Subrequests, subrequestLimit } from "./subrequests.ts";

/** The most results GitHub answers of one search. */
const searchCap = 1000;

/** Whether one more GitHub call, with all its retries, fits in this request. */
export const hasRoom = (count: Subrequests) =>
  count.used <= subrequestLimit - (1 + maxRetries);

export interface ScopeRepo {
  id: number;
  fullName: string;
}

/**
 * Every repository of installation `id` that the token's user has explicit access to;
 * `complete` is false when the pages read did not hold them all.
 */
export async function installationRepos(
  deps: GitHubDeps,
  token: string,
  id: number,
): Promise<{ repos: ScopeRepo[]; complete: boolean }> {
  const repos: ScopeRepo[] = [];
  let total = 0;
  let seen = 0;
  for (let page = 1; page <= maxInstallationPages; page += 1) {
    const query = `per_page=${perPage}&page=${page}`;
    const path = `/user/installations/${id}/repositories?${query}`;
    let answer: Answer;
    try {
      answer = await call(deps, { method: "GET", path, auth: token });
    } catch (error) {
      throw unavailable("Listing the installation's repositories", error);
    }
    const { total_count: count, repositories } = record(answer.data);
    if (typeof count !== "number" || !Array.isArray(repositories)) {
      const message = "GitHub returned no repository list";
      throw new WorkerError(502, "GITHUB_UNAVAILABLE", message);
    }
    total = count;
    seen += repositories.length;
    for (const item of repositories) {
      const { id: repoId, full_name: fullName } = record(item);
      if (typeof repoId === "number" && typeof fullName === "string") {
        repos.push({ id: repoId, fullName });
      }
    }
    if (repositories.length < perPage) {
      break;
    }
  }
  return { repos, complete: seen >= total };
}

/** A delivered Issue's close time and its repository as `owner/name`, lower case. */
export interface Delivery {
  closedAt: number;
  repo: string;
}

/** An instant as GitHub's search takes it, to the second. */
const stamp = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

/** The delivery a search item is, if it is an Issue closed with `delivered`. */
function deliveryOf(item: Record<string, unknown>): Delivery | undefined {
  const { pull_request: pull, labels, closed_at: closed, repository_url: url } = item;
  const closedAt = Date.parse(textOf(closed));
  const repo = /\/repos\/([^/]+\/[^/]+)$/.exec(textOf(url))?.[1];
  const delivered = Array.isArray(labels) &&
    labels.some((label) => record(label).name === nibfinLabels.delivered);
  return pull === undefined && delivered && !Number.isNaN(closedAt) && repo !== undefined
    ? { closedAt, repo: repo.toLowerCase() }
    : undefined;
}

export const rateLimited: OpError = {
  code: "RATE_LIMITED",
  message: "GitHub's rate limit stopped the read",
};
const searchIncomplete: OpError = {
  code: "SEARCH_INCOMPLETE",
  message: "GitHub's search timed out and may have left results out",
};
const searchCapped: OpError = {
  code: "SEARCH_CAPPED",
  message: `GitHub answers at most ${searchCap} results of a search`,
};

export interface Found {
  deliveries: Delivery[];
  /** Why the deliveries may not be all of them; none when they are. */
  problems: OpError[];
}

/**
 * The Issues closed with `delivered` from `from` to `to` that `qualifier` (`repo:`,
 * `user:` or `org:`) covers, by one search paged over the whole period. A failed or cut
 * search is not thrown: what was read is answered with why it may not be all. GitHub
 * cannot sort a search by close time, so no part of the period is then known whole.
 */
export async function searchDelivered(
  deps: GitHubDeps,
  token: string,
  count: Subrequests,
  qualifier: string,
  from: number,
  to: number,
): Promise<Found> {
  // The search is a second wider at each end; the caller cuts at the exact times.
  const since = stamp(Math.floor(from / 1000) * 1000 - 1000);
  const until = stamp(Math.ceil(to / 1000) * 1000 + 1000);
  const q = `is:issue is:closed label:${nibfinLabels.delivered} ` +
    `closed:${since}..${until} ${qualifier}`;
  const base = `/search/issues?q=${encodeURIComponent(q)}&sort=created&order=asc` +
    `&per_page=${perPage}`;
  const deliveries: Delivery[] = [];
  const problems = new Map<string, OpError>();
  const note = (problem: OpError) => problems.set(problem.code, problem);
  const ids = new Set<unknown>();
  let seen = 0;
  for (let page = 1; page <= searchCap / perPage; page += 1) {
    if (!hasRoom(count)) {
      note(outOfRoom);
      break;
    }
    let data: Record<string, unknown>;
    try {
      const path = `${base}&page=${page}`;
      data = record((await call(deps, { method: "GET", path, auth: token })).data);
      if (typeof data.total_count !== "number" || !Array.isArray(data.items)) {
        const message = "GitHub returned no search results";
        throw new WorkerError(502, "GITHUB_UNAVAILABLE", message);
      }
    } catch (error) {
      const limited = error instanceof CallFailed &&
        (error.status === 403 || error.status === 429) &&
        /rate limit/i.test(error.message);
      const failed = error instanceof CallFailed
        ? unavailable("Searching the delivered Issues", error)
        : error;
      note(limited ? rateLimited : unread(failed));
      break;
    }
    const total = data.total_count;
    const items = data.items.map((item) => record(item));
    if (data.incomplete_results === true) {
      note(searchIncomplete);
    }
    if (total > searchCap) {
      note(searchCapped);
    }
    seen += items.length;
    for (const item of items) {
      // The results can change between two pages, which may give an Issue twice.
      const delivery = ids.has(item.id) ? undefined : deliveryOf(item);
      ids.add(item.id);
      if (delivery !== undefined) {
        deliveries.push(delivery);
      }
    }
    if (items.length < perPage || seen >= Math.min(total, searchCap)) {
      break;
    }
  }
  return { deliveries, problems: [...problems.values()] };
}
