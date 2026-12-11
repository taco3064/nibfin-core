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
    clean: { required: ["reviewedHead"], optional: ["notes"] },
    problems: { required: ["reviewedHead", "problems"], optional: ["notes"] },
    blocked: { required: ["reviewedHead", "reason"], optional: ["notes"] },
  },
  fields: {
    reviewedHead: text("The full SHA you reviewed."),
    problems: texts("Each problem Deliver can fix within the Shape."),
    reason: blockedReason,
    notes: texts(
      "Notes about this review that are not problems, such as a skipped comparison.",
    ),
  },
  note:
    "`reviewedHead` must be the pinned head named in the input. The stage posts " +
    "`problems` on the pull request and `reason` on the Issue as written, with " +
    "`notes` beside either (a clean review only logs them), so follow the skill's " +
    "Disclosure rules and never include credentials.",
};

export const reviewerRole: StageRole = {
  name: "pr-review",
  title: "PR review",
  skill: "shape",
  work: "review",
  readOnly: true,
  result: reviewerResult,
};

export type ReviewerResult = { reviewedHead: string; notes: string[] } & (
  | { outcome: "clean" }
  | { outcome: "problems"; problems: string[] }
  | { outcome: "blocked"; reason: string }
);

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
  const notes = textList(result, "notes", true);
  if (result.outcome === "clean") {
    return { outcome: "clean", reviewedHead, notes };
  }
  if (result.outcome === "blocked") {
    const reason = textField(result, "reason");
    return { outcome: "blocked", reviewedHead, notes, reason };
  }
  const problems = textList(result, "problems", false);
  return { outcome: "problems", reviewedHead, notes, problems };
}

/** The scripted reviewer's result when the Issue's script sets none: clean at `head`. */
export function defaultReviewerResult(head: string) {
  return { outcome: "clean", reviewedHead: head };
}
