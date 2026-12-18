// The GitHub reads and writes of the verification line (Proposal R3.61–R3.69): the
// commit status that records a round, the dispatch of a stage's workflow and its run,
// and what a failure's `request` is looked up with.
import type { ActingClient, GitHubClient } from "./client.ts";
import { absentProbe, read, readOptional } from "./errors.ts";
import type { Repo } from "./repo.ts";
import { write, writeOnce } from "./write.ts";

/** The commit status context of the verification line (R3.68). */
const verifyContext = "Nibfin · verify";

/** One `Nibfin · verify` status the App bot wrote. */
export interface VerifyStatus {
  id: number;
  state: string;
  description: string;
  targetUrl: string | undefined;
  createdAt: string;
}

interface RestStatus {
  id: number;
  state: string;
  context: string;
  description: string | null;
  target_url: string | null;
  created_at: string;
  creator: { id: number } | null;
}

const statusOfRest = (status: RestStatus): VerifyStatus => ({
  id: status.id,
  state: status.state,
  description: status.description ?? "",
  targetUrl: status.target_url ?? undefined,
  createdAt: status.created_at,
});

const nameOf = (repo: Repo) => `${repo.owner}/${repo.repo}`;

/**
 * The `Nibfin · verify` statuses of commit `sha` that the actor wrote, newest first, so
 * the first one is the commit's verification state. A status another account wrote
 * under the same context never counts.
 */
export async function readOwnVerifyStatuses(
  client: ActingClient,
  repo: Repo,
  sha: string,
): Promise<VerifyStatus[]> {
  const statuses = await read(`read statuses of ${nameOf(repo)}@${sha}`, () =>
    client.paginate("GET /repos/{owner}/{repo}/commits/{ref}/statuses", {
      ...repo,
      ref: sha,
      per_page: 100,
    }),
  );
  return (statuses as RestStatus[])
    .filter((status) =>
      // GitHub compares status contexts without case.
      status.context.toLowerCase() === verifyContext.toLowerCase() &&
      status.creator?.id === client.actor.id)
    .toSorted((a, b) => b.id - a.id)
    .map(statusOfRest);
}

/**
 * Writes the `Nibfin · verify` status of commit `sha` and returns it. The newest status
 * wins, so a repeated write has the same effect; before a re-send the commit's newest
 * own status is read.
 */
export async function writeVerifyStatus(
  client: ActingClient,
  repo: Repo,
  sha: string,
  status: {
    state: "pending" | "success" | "failure";
    description: string;
    targetUrl?: string;
  },
): Promise<VerifyStatus> {
  const { state, description, targetUrl } = status;
  return write(
    client,
    `write the ${state} status of ${nameOf(repo)}@${sha}`,
    async () => {
      const { data } = await client.request(
        "POST /repos/{owner}/{repo}/statuses/{sha}",
        {
          ...repo,
          sha,
          state,
          description,
          context: verifyContext,
          ...(targetUrl === undefined ? {} : { target_url: targetUrl }),
        },
      );
      return statusOfRest(data as RestStatus);
    },
    {
      confirm: async () => {
        const newest = (await readOwnVerifyStatuses(client, repo, sha)).at(0);
        return newest?.state === state && newest.description === description
          ? newest
          : undefined;
      },
    },
  );
}

/** A dispatched run: its id and page, when GitHub said them. */
interface DispatchedRun {
  runId: number | undefined;
  htmlUrl: string | undefined;
}

/**
 * The oldest `workflow_dispatch` run of workflow file `file` on `branch` created at or
 * after `since` (the first page, 100, of its runs). Any actor's run counts: a real run
 * of the workflow on the branch is a truthful result, and adopting it is better than
 * running a deployment twice. A workflow GitHub does not know has no runs.
 */
export async function findDispatchedRun(
  client: GitHubClient,
  repo: Repo,
  file: string,
  branch: string,
  since: string,
): Promise<{ runId: number; htmlUrl: string } | undefined> {
  const response = await readOptional(
    `list runs of ${file} in ${nameOf(repo)}`,
    () =>
      client.request(
        "GET /repos/{owner}/{repo}/actions/workflows/{workflow_id}/runs",
        {
          ...repo,
          workflow_id: file,
          event: "workflow_dispatch",
          branch,
          per_page: 100,
          request: absentProbe,
        },
      ),
  );
  const found = (response?.data.workflow_runs ?? [])
    // The API types a run id as possibly a bigint; ids are used as numbers here.
    .map((run) => ({ ...run, id: Number(run.id) }))
    .filter((run) => Date.parse(run.created_at) >= Date.parse(since))
    .toSorted((a, b) =>
      Date.parse(a.created_at) - Date.parse(b.created_at) || a.id - b.id)
    .at(0);
  return found === undefined
    ? undefined
    : { runId: found.id, htmlUrl: found.html_url };
}

/**
 * Starts workflow file `file` on `branch` with `workflow_dispatch`. The run id is
 * `undefined` when the answer does not carry it. After an unknown outcome, and before
 * a re-send, the runs since `since` are read, so a run that started is not started
 * again (R1.13, R4.38).
 */
export async function dispatchWorkflow(
  client: ActingClient,
  repo: Repo,
  file: string,
  branch: string,
  since: string,
): Promise<DispatchedRun> {
  return write<DispatchedRun>(
    client,
    `dispatch ${file} on ${nameOf(repo)}:${branch}`,
    async () => {
      const response = await client.request(
        "POST /repos/{owner}/{repo}/actions/workflows/{workflow_id}/dispatches",
        {
          ...repo,
          workflow_id: file,
          ref: branch,
          // Without it, API version 2022-11-28 answers 204 with no run id.
          return_run_details: true,
        },
      );
      const data = response.data as unknown as
        { workflow_run_id?: number; html_url?: string } | undefined;
      return { runId: data?.workflow_run_id, htmlUrl: data?.html_url };
    },
    { confirm: () => findDispatchedRun(client, repo, file, branch, since) },
  );
}

/**
 * One workflow run: whether it is `completed`, how, where, on which commit and at
 * which attempt.
 */
export async function readWorkflowRun(
  client: GitHubClient,
  repo: Repo,
  id: number,
) {
  const { data } = await read(`read run ${id} of ${nameOf(repo)}`, () =>
    client.request("GET /repos/{owner}/{repo}/actions/runs/{run_id}", {
      ...repo,
      run_id: id,
    }),
  );
  return {
    status: data.status,
    conclusion: data.conclusion,
    htmlUrl: data.html_url,
    headSha: data.head_sha,
    attempt: data.run_attempt ?? 1,
  };
}

/**
 * Reruns every job of workflow run `id` with one request. After an answer that does not
 * say it was accepted, `started` reads whether the rerun runs anyway.
 */
export async function rerunWorkflowRun(
  client: ActingClient,
  repo: Repo,
  id: number,
  started: () => Promise<true | undefined>,
): Promise<void> {
  await writeOnce<true>(
    `re-run run ${id} of ${nameOf(repo)}`,
    async () => {
      await client.request("POST /repos/{owner}/{repo}/actions/runs/{run_id}/rerun", {
        ...repo,
        run_id: id,
      });
      return true;
    },
    { confirm: started, recover: started },
  );
}

/**
 * Cancels workflow run `id`. A run that has completed is left alone, also when it
 * completes while the cancel is being sent. GitHub accepting the cancel is enough:
 * the run ends later. With `force` the cancel also ends jobs whose condition still
 * holds, such as `always()`.
 */
export async function cancelWorkflowRun(
  client: ActingClient,
  repo: Repo,
  id: number,
  { force = false }: { force?: boolean } = {},
): Promise<void> {
  const completed = async () =>
    (await readWorkflowRun(client, repo, id)).status === "completed" || undefined;
  if (await completed()) {
    return;
  }
  await write<boolean>(
    client,
    `cancel run ${id} of ${nameOf(repo)}`,
    async () => {
      await client.request(
        `POST /repos/{owner}/{repo}/actions/runs/{run_id}/${
          force ? "force-cancel" : "cancel"}`,
        { ...repo, run_id: id },
      );
      return true;
    },
    { confirm: completed, recover: completed },
  );
}

export interface CommitSummary {
  sha: string;
  /** The committer date in epoch milliseconds. */
  committedAt: number;
}

/** The first page (100) of the commits listed from `sha`, which comes first. */
export async function listCommits(
  client: GitHubClient,
  repo: Repo,
  sha: string,
): Promise<CommitSummary[]> {
  const { data } = await read(`list commits of ${nameOf(repo)} from ${sha}`, () =>
    client.request("GET /repos/{owner}/{repo}/commits", {
      ...repo,
      sha,
      per_page: 100,
    }),
  );
  return data.map((commit) => ({
    sha: commit.sha,
    committedAt: Date.parse(commit.commit.committer?.date ?? ""),
  }));
}

export interface OpenIssue {
  number: number;
  url: string;
  body: string;
  authorId: number | undefined;
  labels: string[];
}

/** Every open Issue (not a pull request) of `repo` whose title is exactly `title`. */
export async function listOpenIssuesTitled(
  client: GitHubClient,
  repo: Repo,
  title: string,
): Promise<OpenIssue[]> {
  const issues = await read(`list open Issues of ${nameOf(repo)}`, () =>
    client.paginate("GET /repos/{owner}/{repo}/issues", {
      ...repo,
      state: "open",
      per_page: 100,
    }),
  );
  return issues
    .filter((issue) => issue.pull_request === undefined && issue.title === title)
    .map((issue) => ({
      number: issue.number,
      url: issue.html_url,
      body: issue.body ?? "",
      authorId: issue.user?.id,
      labels: issue.labels.map((label) =>
        typeof label === "string" ? label : label.name ?? ""),
    }));
}
