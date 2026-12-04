import type { StageRole } from "./prompt.ts";
import {
  blockedReason,
  checkResult,
  invalidResult,
  type ResultDefinition,
  text,
  textField,
  textList,
  texts,
} from "./result.ts";

const reviewerResult: ResultDefinition<"clean" | "problems" | "blocked"> = {
  outcomes: {
    clean: { required: ["reviewedHead"] },
    problems: { required: ["reviewedHead", "problems"] },
    blocked: { required: ["reviewedHead", "reason"] },
  },
  fields: {
    reviewedHead: text("The full SHA you reviewed."),
    problems: texts("Each problem Deliver can fix within the Shape."),
    reason: blockedReason,
  },
  note:
    "`reviewedHead` must be the pinned head named in the input. The stage posts " +
    "`problems` on the pull request and `reason` on the Issue as written, so follow " +
    "the skill's Disclosure rules and never include credentials.",
};

export const reviewerRole: StageRole = {
  name: "pr-review",
  title: "PR review",
  skill: "shape",
  work: "review",
  readOnly: true,
  result: reviewerResult,
};

export type ReviewerResult =
  | { outcome: "clean"; reviewedHead: string }
  | { outcome: "problems"; reviewedHead: string; problems: string[] }
  | { outcome: "blocked"; reviewedHead: string; reason: string };

/**
 * The reviewer's result; its `reviewedHead` must be `head`, the pinned head, or the
 * result is invalid.
 */
export function parseReviewerResult(value: unknown, head: string): ReviewerResult {
  const result = checkResult(reviewerResult, value);
  const reviewedHead = textField(result, "reviewedHead");
  if (reviewedHead !== head) {
    throw invalidResult(`reviewedHead ${reviewedHead} is not the pinned head ${head}`);
  }
  if (result.outcome === "clean") {
    return { outcome: "clean", reviewedHead };
  }
  if (result.outcome === "blocked") {
    return { outcome: "blocked", reviewedHead, reason: textField(result, "reason") };
  }
  const problems = textList(result, "problems", false);
  return { outcome: "problems", reviewedHead, problems };
}

/** The scripted reviewer's result when the Issue's script sets none: clean at `head`. */
export function defaultReviewerResult(head: string) {
  return { outcome: "clean", reviewedHead: head };
}
