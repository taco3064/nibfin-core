import type { GitHubClient } from "./client.ts";
import { read } from "./errors.ts";
import type { Repo } from "./repo.ts";
import { write } from "./write.ts";

/** The run statuses of a workflow run that has not started (#674). */
export const notStartedStatuses = ["requested", "waiting", "pending", "queued"] as const;

export interface QueuedRun {
  id: number;
  /** The run name (`display_title`). */
  title: string;
}

/**
 * The workflow runs of `repo` that have not started yet: one list request (all
 * pages) per status in `notStartedStatuses`, since the API takes one status at a
 * time.
 */
export async function readNotStartedRuns(
  client: GitHubClient,
  repo: Repo,
): Promise<QueuedRun[]> {
  const runs: QueuedRun[] = [];
  for (const status of notStartedStatuses) {
    const page = await read(`list ${status} runs of ${repo.owner}/${repo.repo}`, () =>
      client.paginate("GET /repos/{owner}/{repo}/actions/runs", {
        ...repo,
        status,
        per_page: 100,
      }),
    );
    runs.push(...page.map((run) => ({ id: run.id, title: run.display_title })));
  }
  return runs;
}

/** `GET /repos/{owner}/{repo}`; within a run the read cache shares one request. */
async function readRepo(client: GitHubClient, repo: Repo) {
  const { data } = await read(`read ${repo.owner}/${repo.repo}`, () =>
    client.request("GET /repos/{owner}/{repo}", { ...repo }),
  );
  return data;
}

/** The default branch of `repo`. */
export async function readDefaultBranch(client: GitHubClient, repo: Repo) {
  return (await readRepo(client, repo)).default_branch;
}

/** The user id of `repo`'s owner (`owner.id`; an organisation's id when it owns it). */
export async function readRepoOwnerId(client: GitHubClient, repo: Repo): Promise<number> {
  return Number((await readRepo(client, repo)).owner.id);
}

/**
 * Dispatches `workflow` of `repo` on its default branch with `inputs` and returns
 * the new run's URL when GitHub reports it. A dispatch only wakes an Issue, so a
 * repeated one is harmless (R4.35), and it cannot be confirmed by a re-read: any
 * failure is re-sent without a pre-read up to `maxRetries` times. Then no response
 * or a 5xx is `GITHUB_WRITE_UNCONFIRMED`, any other failure `GITHUB_WRITE_REJECTED`.
 */
export async function dispatchWorkflow(
  client: GitHubClient,
  repo: Repo,
  workflow: string,
  inputs: Readonly<Record<string, string>>,
): Promise<string | undefined> {
  const ref = await readDefaultBranch(client, repo);
  return write(
    client,
    `dispatch ${workflow} of ${repo.owner}/${repo.repo}`,
    async () => {
      const { data } = await client.request(
        "POST /repos/{owner}/{repo}/actions/workflows/{workflow_id}/dispatches",
        { ...repo, workflow_id: workflow, ref, inputs, return_run_details: true },
      );
      return (data as { html_url?: string } | undefined)?.html_url;
    },
    { confirm: () => Promise.resolve(undefined) },
  );
}

/**
 * Sends the `repository_dispatch` event `eventType` to `repo` with `payload` as its
 * `client_payload`. Like `dispatchWorkflow`, it cannot be confirmed by a re-read and
 * a repeated event is harmless (a repeated retest), so any failure is re-sent
 * without a pre-read up to `maxRetries` times. Then no response or a 5xx is
 * `GITHUB_WRITE_UNCONFIRMED`, any other failure `GITHUB_WRITE_REJECTED`.
 */
export async function dispatchRepository(
  client: GitHubClient,
  repo: Repo,
  eventType: string,
  payload: Readonly<Record<string, unknown>>,
): Promise<void> {
  await write(
    client,
    `send ${eventType} to ${repo.owner}/${repo.repo}`,
    async () => {
      await client.request("POST /repos/{owner}/{repo}/dispatches", {
        ...repo,
        event_type: eventType,
        client_payload: payload,
      });
    },
    { confirm: () => Promise.resolve(undefined) },
  );
}

/** A workflow run of the execution repository as `readRunsSince` lists it. */
export interface ListedRun {
  id: number;
  /** The run name (`display_title`). */
  title: string;
  /** The workflow file, e.g. `.github/workflows/nibfin-shared-runner.yml`. */
  path: string;
  status: string | null;
  attempt: number;
}

/**
 * The workflow runs of `repo` created at or after `since`, in any status: one list
 * request (all pages) with `created=>=<since>`. Callers filter by path and title
 * themselves, so a GitHub that ignored the filter only costs more pages.
 */
export async function readRunsSince(
  client: GitHubClient,
  repo: Repo,
  since: string,
): Promise<ListedRun[]> {
  const runs = await read(`list runs of ${repo.owner}/${repo.repo} since ${since}`, () =>
    client.paginate("GET /repos/{owner}/{repo}/actions/runs", {
      ...repo,
      created: `>=${since}`,
      per_page: 100,
    }),
  );
  return runs.map((run) => ({
    id: run.id,
    title: run.display_title,
    path: run.path,
    status: run.status,
    attempt: run.run_attempt ?? 1,
  }));
}

/** A single workflow run as `readRun` reads it. */
export interface WorkflowRunDetail extends ListedRun {
  conclusion: string | null;
  createdAt: string;
}

/** Workflow run `runId` of `repo` (`GET …/actions/runs/{id}`). */
export async function readRun(
  client: GitHubClient,
  repo: Repo,
  runId: number,
): Promise<WorkflowRunDetail> {
  const { data } = await read(`read run ${runId} of ${repo.owner}/${repo.repo}`, () =>
    client.request("GET /repos/{owner}/{repo}/actions/runs/{run_id}", {
      ...repo,
      run_id: runId,
    }),
  );
  return {
    id: Number(data.id),
    title: data.display_title,
    path: data.path,
    status: data.status,
    attempt: data.run_attempt ?? 1,
    conclusion: data.conclusion,
    createdAt: data.created_at,
  };
}
