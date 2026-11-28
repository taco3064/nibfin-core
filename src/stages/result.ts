import { isRecord, type JsonRecord } from "../agent/json.ts";
import { StageError } from "./errors.ts";

export const resultFence = "```nibfin-result";

/** The result instructions of a role: the block, its JSON objects, then a note. */
export function resultFormat(objects: readonly string[], note: string): string {
  return [
    "End your final message with one block like this; only the last such block counts:",
    "",
    resultFence,
    "<one of the JSON objects below>",
    "```",
    "",
    `Its opening line must be exactly ${resultFence} and its closing line exactly`,
    "```. The JSON object is one of:",
    "",
    ...objects,
    "",
    note,
  ].join("\n");
}

export const blockedObject =
  '{"outcome": "blocked", "reason": "<the underlying cause and evidence>"}';

/**
 * The text of every complete fenced block whose info string is exactly `info`, in
 * order. As in Markdown, the fence may be longer than 3 backticks (a body may contain
 * ```), and the block closes at a line of only backticks at least as long as its
 * opening fence.
 */
export function fencedBlocks(text: string, info: string): string[] {
  let block: string[] | undefined;
  let fence = "";
  const blocks: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (block === undefined) {
      const open = /^(`{3,})(.*)$/.exec(line);
      if (open !== null && open[2] === info) {
        block = [];
        fence = open[1];
      }
    } else if (/^`+$/.test(line) && line.length >= fence.length) {
      blocks.push(block.join("\n"));
      block = undefined;
    } else {
      block.push(line);
    }
  }
  return blocks;
}

/** A result the stage cannot use; the message keeps the agent's final message. */
export function invalidResult(reason: string, finalMessage: string): StageError {
  const message =
    `The agent result is invalid: ${reason}.\n` + `Final message:\n${finalMessage}`;
  return new StageError("STAGE_RESULT_INVALID", message);
}

/**
 * The JSON object in the last block whose opening line is exactly ```` ```nibfin-result
 * ```` and closing line exactly ```` ``` ````, with an `outcome` from `outcomes`.
 * Anything else is `STAGE_RESULT_INVALID`. Role schemas check the other fields.
 */
export function parseAgentResult<Outcome extends string>(
  finalMessage: string,
  outcomes: readonly Outcome[],
): JsonRecord & { outcome: Outcome } {
  const block = fencedBlocks(finalMessage, "nibfin-result").at(-1);
  if (block === undefined) {
    throw invalidResult("no nibfin-result block", finalMessage);
  }
  let value: unknown;
  try {
    value = JSON.parse(block);
  } catch {
    throw invalidResult("the nibfin-result block is not JSON", finalMessage);
  }
  if (!isRecord(value)) {
    throw invalidResult("the nibfin-result block is not a JSON object", finalMessage);
  }
  const outcome = outcomes.find((candidate) => candidate === value.outcome);
  if (outcome === undefined) {
    const expected = outcomes.map((name) => JSON.stringify(name)).join(", ");
    throw invalidResult(`outcome must be one of ${expected}`, finalMessage);
  }
  return { ...value, outcome };
}

/** A non-empty string field of a result, else `STAGE_RESULT_INVALID`. */
export function textField(
  result: JsonRecord,
  field: string,
  finalMessage: string,
): string {
  const value = result[field];
  if (typeof value !== "string" || value.trim() === "") {
    throw invalidResult(`${field} must be a non-empty string`, finalMessage);
  }
  return value;
}
