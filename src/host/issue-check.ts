// What the host reads of a failed job's Issue around its failure report.
import type { ActingClient } from "../github/client.ts";
import { isIssueClosed, isIssueDeleted } from "../github/issue-state.ts";
import type { IssueRef } from "../github/repo.ts";
import { describeFailure } from "../stages/pending.ts";
import type { HostJob } from "./job.ts";
import type { JobLog } from "./job-log.ts";
import { issueClosed, type Outcome } from "./outcome.ts";

/**
 * The stages that do not run on a closed Issue. Route and finish Jobs do, so their
 * failures are reported whatever the Issue's state.
 */
const openIssueStages: readonly HostJob["stage"][] =
  ["scope", "shape", "deliver", "review", "repair"];

/**
 * The outcome that replaces `outcome` when the Issue was closed while the job ran
 * (Proposal R4.64): only for a stage that does not run on a closed Issue, and only when
 * Core reported no cause, since a Core that did has already judged the Issue. The
 * original cause stays in the job log. A read that fails is thrown.
 */
export async function closedMeanwhile(
  client: ActingClient,
  issue: IssueRef,
  job: HostJob,
  outcome: Outcome,
  log: JobLog,
): Promise<Outcome | undefined> {
  const judged = outcome.reported === true || !openIssueStages.includes(job.stage);
  if (judged || !(await isIssueClosed(client, issue))) {
    return undefined;
  }
  const cause = outcome.cause;
  log.line(cause === undefined ? outcome.result : describeFailure(cause));
  log.line("The Issue was closed while the job ran, so nothing is written to it");
  return { result: issueClosed, failed: false };
}

/** Whether the Issue is confirmed deleted; a check that fails confirms nothing. */
export async function issueDeleted(
  client: ActingClient,
  issue: IssueRef,
  log: JobLog,
): Promise<boolean> {
  try {
    return await isIssueDeleted(client, issue);
  } catch (error) {
    log.line(describeFailure(error));
    return false;
  }
}
