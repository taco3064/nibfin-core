import { cdSourceOf, type GitHubClient } from "./client.ts";
import { read } from "./errors.ts";
import { isNibfinWorkflow } from "./nibfin-workflows.ts";
import type { Repo } from "./repo.ts";
import { type RunState, runState } from "./run-state.ts";

export interface WorkflowRunSummary {
  id: number;
  name: string;
  path: string;
  status: string | null;
  conclusion: string | null;
  state: RunState;
  url: string;
}

/** The push runs a merge commit triggered on its base branch. */
export interface CdState {
  mergeCommitSha: string;
  /**
   * True once the push runs of the merge commit are known: the commit has a push run,
   * or its push woke this job (the client's `seenCommit`, Proposal R3.35).
   */
  pushRunsKnown: boolean;
  /** The CD set: the newest run per workflow `path`, excluding Nibfin's workflows. */
  runs: WorkflowRunSummary[];
}

/**
 * The push runs of `mergeCommitSha` on `baseRef`: its CD set, and whether the runs of
 * that push are known (see `pushRunsKnown`).
 */
export async function readCdRuns(
  client: GitHubClient,
  repo: Repo,
  baseRef: string,
  mergeCommitSha: string,
): Promise<CdState> {
  const where = `${repo.owner}/${repo.repo}@${mergeCommitSha}`;
  const runs = await read(`read push runs of ${where}`, () =>
    client.paginate("GET /repos/{owner}/{repo}/actions/runs", {
      ...repo,
      event: "push",
      branch: baseRef,
      head_sha: mergeCommitSha,
      per_page: 100,
    }),
  );
  const pushRuns = runs.filter(
    (run) => run.event === "push" && run.head_sha === mergeCommitSha,
  );
  const newest = new Map<string, (typeof pushRuns)[number]>();
  for (const run of pushRuns.filter((candidate) => !isNibfinWorkflow(candidate.name))) {
    const current = newest.get(run.path);
    if (!current || run.id > current.id) {
      newest.set(run.path, run);
    }
  }
  const seen = cdSourceOf(client)?.seenCommit === mergeCommitSha;
  return {
    mergeCommitSha,
    pushRunsKnown: pushRuns.length > 0 || seen,
    runs: [...newest.values()].map((run) => ({
      id: run.id,
      name: run.name ?? "",
      path: run.path,
      status: run.status,
      conclusion: run.conclusion,
      state: runState(run.status, run.conclusion),
      url: run.html_url,
    })),
  };
}
