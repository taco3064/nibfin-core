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
    ...textBlockFormat,
    "",
    note,
  ].join("\n");
}

/** How a result carries long text outside the JSON; the same for every role. */
const textBlockFormat = [
  'Any string value may be written as {"nibfin-text": "<name>"}, with the text in a',
  "block whose opening line is ```nibfin-text <name> and whose closing line is",
  "exactly ```nibfin-text-end <name> (a name of letters, digits, '.', '_' or '-').",
  "Write every multi-line or long text this way (a Shape, a reason, an Issue body, a",
  "finding, a problem), so it needs no JSON escaping; fenced examples inside the text",
  "are fine. The text must not contain its own closing line on a line of its own. Put",
  "the text blocks before the result block in the same final message. For example:",
  "",
  "```nibfin-text reason",
  'The "build" step fails:',
  "```",
  "error: \\d is not allowed",
  "```",
  "```nibfin-text-end reason",
  resultFence,
  '{"outcome": "blocked", "reason": {"nibfin-text": "reason"}}',
  "```",
];

export const blockedObject =
  '{"outcome": "blocked", "reason": "<the underlying cause and evidence>"}';

/** The fence and info string of a line that opens a fenced block, if it does. */
function fenceOpening(line: string): { fence: string; info: string } | undefined {
  const open = /^(`{3,})(.*)$/.exec(line);
  return open === null ? undefined : { fence: open[1], info: open[2] };
}

/** Whether `line` closes a fenced block opened with `fence`, as in Markdown. */
function closesFence(line: string, fence: string): boolean {
  return /^`+$/.test(line) && line.length >= fence.length;
}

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
      const open = fenceOpening(line);
      if (open?.info === info) {
        block = [];
        fence = open.fence;
      }
    } else if (closesFence(line, fence)) {
      blocks.push(block.join("\n"));
      block = undefined;
    } else {
      block.push(line);
    }
  }
  return blocks;
}

const textInfo = "nibfin-text";
const textEndInfo = "nibfin-text-end";
const textName = "[A-Za-z0-9._-]+";
const textOpening = new RegExp(`^(\`{3,})${textInfo} (${textName})$`);
const textClosing = new RegExp(`^\`{3,}${textEndInfo} (${textName})$`);

/** A block being read: its kind, opening fence, and for a text block its name and end. */
interface OpenBlock {
  kind: "result" | "text";
  fence: string;
  end: string;
  name: string;
}

/** The result blocks and named text blocks of an agent's final message. */
interface MessageBlocks {
  results: string[];
  texts: Map<string, string>;
}

/**
 * Reads the `nibfin-result` blocks and the `nibfin-text <name>` blocks of a final
 * message in one pass. A result block opens and closes as in `fencedBlocks`. A text
 * block closes only at its own opening line with `nibfin-text` replaced by
 * `nibfin-text-end`, so fences and result openers inside it are body text. A text
 * block that never closes, or a text closing line outside any block, is
 * `STAGE_RESULT_INVALID`. For a repeated name the last block counts.
 */
function scanMessage(finalMessage: string): MessageBlocks {
  const results: string[] = [];
  const texts = new Map<string, string>();
  let open: OpenBlock | undefined;
  let body: string[] = [];
  for (const line of finalMessage.split(/\r?\n/)) {
    if (open === undefined) {
      const text = textOpening.exec(line);
      const stray = textClosing.exec(line);
      const fenced = fenceOpening(line);
      if (text !== null) {
        const [, fence, name] = text;
        open = { kind: "text", fence, end: `${fence}${textEndInfo} ${name}`, name };
        body = [];
      } else if (stray !== null) {
        throw invalidResult(
          `stray closing line for ${textInfo} block "${stray[1]}"`,
          finalMessage,
        );
      } else if (fenced?.info === "nibfin-result") {
        open = { kind: "result", fence: fenced.fence, end: "", name: "" };
        body = [];
      }
    } else if (open.kind === "text" ? line === open.end : closesFence(line, open.fence)) {
      if (open.kind === "text") {
        texts.set(open.name, body.join("\n"));
      } else {
        results.push(body.join("\n"));
      }
      open = undefined;
    } else {
      body.push(line);
    }
  }
  if (open?.kind === "text") {
    throw invalidResult(
      `${textInfo} block "${open.name}" has no closing line ${open.end}`,
      finalMessage,
    );
  }
  return { results, texts };
}

/**
 * `value` with every `{"nibfin-text": "<name>"}` object, at any depth, replaced by the
 * body of the text block of that name. A missing block or a malformed reference is
 * `STAGE_RESULT_INVALID`.
 */
function resolveTexts(
  value: unknown,
  texts: Map<string, string>,
  finalMessage: string,
): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => resolveTexts(item, texts, finalMessage));
  }
  if (!isRecord(value)) {
    return value;
  }
  if (Object.hasOwn(value, textInfo)) {
    const name = value[textInfo];
    if (typeof name !== "string" || Object.keys(value).length !== 1) {
      throw invalidResult(
        `a ${textInfo} reference must be an object whose only key is "${textInfo}" ` +
          "with a block name as its string value",
        finalMessage,
      );
    }
    const text = texts.get(name);
    if (text === undefined) {
      throw invalidResult(`no ${textInfo} block named "${name}"`, finalMessage);
    }
    return text;
  }
  const entries = Object.entries(value);
  return Object.fromEntries(
    entries.map(([key, item]) => [key, resolveTexts(item, texts, finalMessage)]),
  );
}

/** A result the stage cannot use; the message keeps the agent's final message. */
export function invalidResult(reason: string, finalMessage: string): StageError {
  const message =
    `The agent result is invalid: ${reason}.\n` + `Final message:\n${finalMessage}`;
  return new StageError("STAGE_RESULT_INVALID", message);
}

/**
 * The JSON object in the last block whose opening line is exactly ```` ```nibfin-result
 * ```` and closing line exactly ```` ``` ````, with an `outcome` from `outcomes`. Every
 * `{"nibfin-text": "<name>"}` in it is replaced by the named text block of the same
 * message, read verbatim, so long text needs no JSON escaping. Anything else is
 * `STAGE_RESULT_INVALID`. Role schemas check the other fields.
 */
export function parseAgentResult<Outcome extends string>(
  finalMessage: string,
  outcomes: readonly Outcome[],
): JsonRecord & { outcome: Outcome } {
  const { results, texts } = scanMessage(finalMessage);
  const block = results.at(-1);
  if (block === undefined) {
    throw invalidResult("no nibfin-result block", finalMessage);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(block);
  } catch (error) {
    const detail = (error as Error).message;
    throw invalidResult(`the nibfin-result block is not JSON (${detail})`, finalMessage);
  }
  const value = resolveTexts(parsed, texts, finalMessage);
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
