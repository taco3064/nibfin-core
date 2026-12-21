import type { StageRole } from "./prompt.ts";
import type { ThreadReply } from "./review-threads.ts";
import type { JsonRecord } from "../agent/json.ts";
import {
  blockedReason,
  checkResult,
  invalidResult,
  objects,
  type ResultDefinition,
  text,
  textField,
  textList,
  texts,
} from "./result.ts";

const postedNote =
  "The stage posts `reason` on the Issue as written; never include credentials.";

const writerResult: ResultDefinition<"done" | "shape-wrong" | "blocked"> = {
  outcomes: {
    done: { required: [], optional: ["replies"] },
    "shape-wrong": { required: ["reason"] },
    blocked: { required: ["reason"] },
  },
  fields: {
    reason: text(
      "For shape-wrong, the exact conflicting Shape, Issue and product-authority " +
        "clauses; for blocked, the underlying cause and evidence.",
    ),
    replies: objects(
      {
        thread: text("The id of a review thread the fix reason lists."),
        reply: text(
          "Why no change is needed there, or what already covers it. It is posted " +
            "publicly as written; never include credentials.",
        ),
      },
      "For done, one reply for each listed review thread that the code does not fix; " +
        "a thread without one counts as fixed in the code.",
    ),
  },
  note: postedNote,
};

export const writerRole: StageRole = {
  name: "deliver-writer",
  title: "Writer",
  skill: "deliver",
  work: "deliver",
  readOnly: false,
  result: writerResult,
};

const acceptorResult: ResultDefinition<"pass" | "defects" | "blocked"> = {
  outcomes: {
    pass: { required: [] },
    defects: { required: ["defects"] },
    blocked: { required: ["reason"] },
  },
  fields: {
    defects: texts("Each defect: the requirement, the finding and its source evidence."),
    reason: blockedReason,
  },
  note: postedNote,
};

export const acceptorRole: StageRole = {
  name: "deliver-acceptor",
  title: "Accept sub agent",
  skill: "accept",
  work: "accept",
  readOnly: true,
  result: acceptorResult,
};

export type WriterResult =
  | { outcome: "done"; replies: ThreadReply[] }
  | { outcome: "shape-wrong"; reason: string }
  | { outcome: "blocked"; reason: string };

export type AcceptorResult =
  | { outcome: "pass" }
  | { outcome: "defects"; defects: string[] }
  | { outcome: "blocked"; reason: string };

/** The replies of a `done` result: at most one for each handed-over thread. */
function parseReplies(value: unknown, threads: readonly string[]): ThreadReply[] {
  const left = new Set(threads);
  return ((value ?? []) as JsonRecord[]).map((item) => {
    const thread = textField(item, "thread");
    if (!left.delete(thread)) {
      throw invalidResult(
        "each reply must name a listed review thread, and each thread only once",
      );
    }
    return { thread, reply: textField(item, "reply") };
  });
}

/** `threads` are the ids of the review threads handed to the Writer. */
export function parseWriterResult(
  value: unknown,
  threads: readonly string[] = [],
): WriterResult {
  const result = checkResult(writerResult, value);
  if (result.outcome === "done") {
    return { outcome: "done", replies: parseReplies(result.replies, threads) };
  }
  return { outcome: result.outcome, reason: textField(result, "reason") };
}

export function parseAcceptorResult(value: unknown): AcceptorResult {
  const result = checkResult(acceptorResult, value);
  if (result.outcome === "pass") {
    return { outcome: "pass" };
  }
  if (result.outcome === "blocked") {
    return { outcome: "blocked", reason: textField(result, "reason") };
  }
  return { outcome: "defects", defects: textList(result, "defects", false) };
}

/** The file a scripted Writer adds when the Issue's script names no files. */
export function scriptedWriterFile(issue: number): string {
  return `scripted/issue-${issue}.md`;
}

/** The scripted Writer's result when the Issue's script sets none. */
export const defaultWriterResult = { outcome: "done" };

/** The scripted Acceptor's result when the Issue's script sets none. */
export const defaultAcceptorResult = { outcome: "pass" };
