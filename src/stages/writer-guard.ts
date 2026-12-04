import {
  type GitHubClient,
  GitHubError,
  nibfinRunTitle,
  type Repo,
} from "../github/index.ts";
import type { JobContext } from "./context.ts";
import { StageError } from "./errors.ts";

/** The run name every Deliver Job of an Issue gets, which the check looks for (#674). */
export function deliverRunName(repo: Repo, issue: number): string {
  return nibfinRunTitle(repo, issue, "deliver");
}

function missing(field: string): StageError {
  return new StageError("STAGE_INPUT_INVALID", `${field} is missing`);
}

/**
 * Confirms no other Deliver Job of the Issue is running, so a redo starts only after
 * the previous Writer stopped. GitHub has no query for a concurrency holder, so this
 * lists the in-progress workflow runs of the execution repository (all workflows,
 * every page) other than this Job's run, and matches the run name. Another match is
 * `STAGE_WRITER_ACTIVE`: the outcome is Pending and nothing is written.
 *
 * Under the Worker route there are no Actions runs to list, and nothing is read. The
 * Worker starts one job per Issue at a time, and a started job stays started until
 * its host acks it after the container exited, or until the host has been offline
 * past the Worker's limit and the job is taken back, which counts as stopped
 * (Proposal R3.44, R4.23, R4.36, R4.62); that is what keeps a second Writer out. It
 * does not hold after a host is revoked: the Worker then requeues that host's started
 * jobs while their containers may still run, until their installation token expires
 * (at most an hour). Core sees no difference between such a requeued Deliver and a
 * first one, so this check cannot confirm the previous Writer stopped in that case.
 */
export async function requireNoOtherWriter(
  client: GitHubClient,
  context: JobContext,
): Promise<void> {
  if (context.route?.kind === "worker") {
    return;
  }
  const { runRepo, runId } = context;
  if (runRepo === undefined) {
    throw missing("NIBFIN_RUN_REPO");
  }
  if (runId === undefined) {
    throw missing("NIBFIN_RUN_ID");
  }
  const where = `${runRepo.owner}/${runRepo.repo}`;
  let runs;
  try {
    runs = await client.paginate("GET /repos/{owner}/{repo}/actions/runs", {
      ...runRepo,
      status: "in_progress",
      per_page: 100,
    });
  } catch (error) {
    throw new GitHubError("GITHUB_READ_FAILED", `read runs of ${where}`, error);
  }
  const name = deliverRunName(context.repo, context.issue);
  const other = runs.find(
    (run) =>
      run.id !== runId &&
      run.status === "in_progress" &&
      (run.display_title === name || run.name === name),
  );
  if (other !== undefined) {
    const message =
      `Another Deliver Job of this Issue is still running (${other.html_url}); ` +
      "the redo waits until it stops.";
    throw new StageError("STAGE_WRITER_ACTIVE", message);
  }
}
