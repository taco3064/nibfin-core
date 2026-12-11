import type {
  DeliveryMode,
  PullRequestState,
  RequiredCheckResult,
} from "../github/index.ts";
import { commandList, type DeliverSources } from "./deliver-prompts.ts";
import { fenced, type PromptSection } from "./prompt.ts";

/** What the reviewer reads about the pinned head of the pull request. */
export interface ReviewSources {
  /** The current Issue and its approved Shape, read for this run. */
  requirements: DeliverSources;
  pullRequest: PullRequestState;
  /** The pinned head: the only head the reviewer may review. */
  head: string;
  base: string;
  diff: string;
  /** How the repository delivers; only `traditional` reviews with the head's CI. */
  delivery: DeliveryMode;
  /** The `checks` of the base checkout's settings; `undefined` when none. */
  checks?: readonly string[];
  /**
   * The CI of the pinned head: one result per required check of the base, or every
   * check on the head when the base requires none (Proposal R3.57).
   */
  results: RequiredCheckResult[];
}

function ciText(sources: ReviewSources): string {
  // Results are empty only when the base requires no checks and the head has none.
  if (sources.results.length === 0) {
    return `\`${sources.base}\` requires no checks and the head has none.`;
  }
  const lines = sources.results.map(
    (result) => `- ${result.context}: ${result.state} (${result.url ?? "no URL"})`,
  );
  const title =
    sources.pullRequest.ci?.basis === "all"
      ? `\`${sources.base}\` requires no checks; all checks on ${sources.head}:`
      : `Required checks of \`${sources.base}\` on ${sources.head}:`;
  return [title, "", ...lines].join("\n");
}

function authorityText(base: string): string {
  return (
    "Read the product authority the repository designates as it is on the base " +
    `branch: \`git show refs/remotes/origin/${base}:<path>\`. The pull request may ` +
    "change files in the workspace, including that document; the base version is " +
    "the authority."
  );
}

/** What takes the place of the CI results when the merge does not wait for CI. */
const afterMergeText =
  "This repository uses after-merge verification: it is verified after the merge, " +
  "and pull request CI is not a basis for this review. A missing or failed pull " +
  "request check is not a review problem or a reason to wait.";

/** What the stage itself runs between a clean review and the merge. */
function preMergeText(checks: readonly string[] | undefined): string {
  if (checks === undefined) {
    return (
      "The repository declares no `checks` in `.nibfin/settings.json`, so no " +
      "pre-merge recheck runs."
    );
  }
  return (
    "After a clean review, the stage rebases the head onto the newest base and runs " +
    "these declared `checks` before merging. Do not run them yourself.\n\n" +
    commandList(checks)
  );
}

/**
 * The prompt sections of the reviewer: requirements, pinned head, diff and, by the
 * delivery mode, the head's CI or the note that CI does not count.
 */
export function reviewSections(sources: ReviewSources): PromptSection[] {
  const { requirements } = sources;
  const body = requirements.body.trim() === "" ? "(no description)" : requirements.body;
  return [
    {
      title: "Task",
      body:
        `Review pull request ${sources.pullRequest.url} at the pinned head ` +
        `${sources.head} against the current Issue and its approved Shape.`,
    },
    {
      title: "Current Issue",
      body: `URL: ${requirements.issueUrl}\nTitle: ${requirements.title}\n\n${body}`,
    },
    { title: "Approved Shape", body: requirements.shape },
    { title: "Product authority", body: authorityText(sources.base) },
    {
      title: "Pinned head",
      body:
        `The workspace has ${sources.head} checked out (detached). Review only this ` +
        "head and return it as `reviewedHead`.",
    },
    {
      title: `Pull request diff against origin/${sources.base}`,
      body: fenced(sources.diff, "diff"),
    },
    sources.delivery === "traditional"
      ? { title: "CI results for the pinned head", body: ciText(sources) }
      : {
          title: "Delivery mode",
          body: `${afterMergeText}\n\n${preMergeText(sources.checks)}`,
        },
  ];
}
