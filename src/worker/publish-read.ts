// One read of GitHub with the signed-in user's token, and the Issue as it answers it,
// for the reads of `publish_plan` and `publish_apply` (Proposal R14.18).
import type { Config, WorkerEnv } from "./config.ts";
import { call, CallFailed, type GitHubDeps, record, textOf } from "./github.ts";
import { WorkerError } from "./http.ts";
import type { Limit } from "./publish-time.ts";
import type { Subrequests } from "./subrequests.ts";

/**
 * What the reads work with; `deps` counts each of its fetches in `count` and ends with
 * `limit`.
 */
export interface Reader {
  deps: GitHubDeps;
  env: WorkerEnv;
  app: Config;
  origin: string;
  token: string;
  count: Subrequests;
  limit: Limit;
  user: { id: number; login: string };
}

/** An Issue as GitHub answers it. */
export interface GitHubIssue {
  /** The REST `id`, which `issue_id` of a dependency names. */
  id: number;
  number: number;
  url: string;
  title: string;
  body: string;
  state: string;
  stateReason: string;
  labels: string[];
  assignees: string[];
  userId: unknown;
  pull: boolean;
}

export const items = (value: unknown) => (Array.isArray(value) ? value.map(record) : []);

export function issueOf(data: unknown): GitHubIssue {
  const issue = record(data);
  return {
    id: Number(issue.id),
    number: Number(issue.number),
    url: textOf(issue.html_url),
    title: textOf(issue.title),
    body: textOf(issue.body),
    state: textOf(issue.state),
    stateReason: textOf(issue.state_reason),
    labels: items(issue.labels).map((label) => textOf(label.name)),
    assignees: items(issue.assignees).map((user) => textOf(user.login)),
    userId: record(issue.user).id,
    pull: issue.pull_request !== undefined,
  };
}

export function repositoryPath(repository: string): string {
  const [owner, name] = repository.split("/");
  return `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
}

/** A GitHub refusal of the user's token, which the tool runner refreshes it for. */
export function refusedToken(error: unknown): void {
  if (error instanceof CallFailed && error.status === 401) {
    const message = "GitHub did not accept the token";
    throw new WorkerError(401, "USER_TOKEN_INVALID", message);
  }
}

/** One read with the user's token; with `absent`, a 404 is an answer. */
export async function readGitHub(reader: Reader, path: string, absent = false) {
  const request = { method: "GET", path, auth: reader.token };
  try {
    return await call(reader.deps, request, absent);
  } catch (error) {
    refusedToken(error);
    if (error instanceof CallFailed) {
      const message = `Reading GitHub failed (${error.status})`;
      throw new WorkerError(502, "GITHUB_UNAVAILABLE", message);
    }
    throw error;
  }
}
