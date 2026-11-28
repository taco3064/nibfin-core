import {
  type DependencyIssue,
  deriveStage,
  GitHubError,
  readBlocking,
  readIssueSnapshot,
  type Stage,
  undeliveredBlockers,
} from "../github/index.ts";
import { issueOf } from "./agent.ts";
import type { WakeTarget } from "./next.ts";
import type { ReviewScope } from "./review-scope.ts";

function whyNot(stage: Extract<Stage, { stage: "ineligible" }>): string {
  if (stage.reason === "blocked") {
    const urls = stage.blockers.map((blocker) => blocker.url);
    return `blocked by ${urls.join(", ")}`;
  }
  return stage.reason;
}

/** The stage of one downstream Issue, or why it could not be read. */
async function downstreamStage(scope: ReviewScope, issue: DependencyIssue) {
  try {
    const repo = { owner: issue.owner, repo: issue.repo };
    const snapshot = await readIssueSnapshot(scope.client, repo, issue.number);
    return deriveStage(snapshot);
  } catch (error) {
    if (error instanceof GitHubError) {
      return { stage: "unreadable" as const, reason: error.message };
    }
    throw error;
  }
}

/** Blockers of a still-blocked stage that can never clear; empty otherwise. */
function deadBlockers(stage: Extract<Stage, { stage: "ineligible" }>) {
  return stage.reason === "blocked" ? undeliveredBlockers(stage.blockers) : [];
}

/**
 * The Issues this Issue blocks, in any repository, that are now at `shape` or a
 * delivery stage, or still blocked by an Issue closed without `delivered` (their own
 * route stops them with `pending` instead of letting them wait silently). Every other
 * one is logged with its reason (still blocked by open Issues, `no-assignee`,
 * `paused`, unreadable, …) and never woken.
 */
export async function wakeDownstream(scope: ReviewScope): Promise<WakeTarget[]> {
  const { client, deps } = scope;
  const downstream = await readBlocking(client, issueOf(scope.context));
  const wake: WakeTarget[] = [];
  for (const issue of downstream) {
    const name = `${issue.owner}/${issue.repo}#${issue.number}`;
    const stage = await downstreamStage(scope, issue);
    if (stage.stage === "unreadable") {
      deps.log(`Not waking ${name}: it cannot be read (${stage.reason})`);
    } else if (stage.stage === "ineligible" && deadBlockers(stage).length === 0) {
      deps.log(`Not waking ${name}: ${whyNot(stage)}`);
    } else if (stage.stage === "ineligible") {
      const urls = deadBlockers(stage).map((blocker) => blocker.url);
      deps.log(`Waking ${name}: ${urls.join(", ")} closed without delivered`);
      wake.push({ repo: `${issue.owner}/${issue.repo}`, issue: issue.number });
    } else {
      deps.log(`Waking ${name} (${stage.stage})`);
      wake.push({ repo: `${issue.owner}/${issue.repo}`, issue: issue.number });
    }
  }
  return wake;
}
