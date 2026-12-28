// Reading the comment that explains a `pending` stop (`pending` or `scope-request`):
// the lines Core itself writes into it, and nothing a failure message or an agent put
// there. The repair stage and the Nibfin Worker share it, so it imports only
// `repair-format.ts` at run time: no Node built-in, no GitHub client and no agent code.
import { scopeRequestCommentKey } from "./repair-format.ts";

/**
 * The codes of a stop whose cause a person has to fix before Nibfin can go on: while
 * it is there, the stage stops the same way again. The repair stage always hands these
 * to a person, and the MCP tool `exclusion` names fixing them as the next step.
 */
const fixFirstCodes = [
  "CONFIG_INVALID",
  "STAGE_IMAGE_BUILD_FAILED",
  "AGENT_LOGIN_PROTECTION_FAILED",
] as const;

export type FixFirstCode = (typeof fixFirstCodes)[number];

export const isFixFirstCode = (code: string | undefined): code is FixFirstCode =>
  (fixFirstCodes as ReadonlyArray<string | undefined>).includes(code);

/**
 * The sentence a `pending` comment carries for a failure that looks temporary. Only
 * `pendingBody` writes it; the repair stage reads it.
 */
export const temporarySentence =
  "This looks temporary (network, GitHub or a single agent run); removing the " +
  "label retries it.";

/** The start of the usage-limit note; `it resets at` follows when the CLI said so. */
export const usageLimitLead = "The provider's usage limit was reached;";

/** What Core's own lines of a cause comment say (see `readCause`). */
export interface PendingCause {
  /** The `- Code:` value; absent for `none` or when there is no such line. */
  code: string | undefined;
  /** The `- Run:` URL of the run that stopped. */
  run: string | undefined;
  /** Whether the trailer carries `temporarySentence`. */
  temporary: boolean;
  /** The usage-limit reset as the CLI reported it, from the trailer. */
  reset: string | undefined;
  /** Whether the header says the repair stage itself failed (`- Stage: \`repair\``). */
  fromRepair: boolean;
}

/** A `pending` comment body split at its message fence (`splitPendingBody`). */
interface PendingParts {
  /** The lines before the fence (the whole body when there is no fence). */
  header: readonly string[];
  /** The lines inside the fence; absent when there is no fence. */
  message: readonly string[] | undefined;
  /** The lines after the fence (the whole body when there is no fence). */
  trailer: readonly string[];
}

/**
 * Splits a `pending` comment body into Core's header, the fenced failure message and
 * Core's trailer. The fence opens at the first ```` ```text ```` line and closes at the
 * last ```` ``` ```` line after it, so a message holding fence lines of its own stays
 * inside it.
 */
function splitPendingBody(body: string): PendingParts {
  const lines = body.split("\n");
  const open = lines.indexOf("```text");
  const close = lines.lastIndexOf("```");
  if (open === -1 || close <= open) {
    return { header: lines, message: undefined, trailer: lines };
  }
  return {
    header: lines.slice(0, open),
    message: lines.slice(open + 1, close),
    trailer: lines.slice(close + 1),
  };
}

/**
 * The failure message a `pending` comment quotes in its fence, or `undefined` when the
 * body has no fence (the run-log form `pendingBody` writes after GitHub rejected the
 * body with the message).
 */
export function readPendingMessage(body: string): string | undefined {
  return splitPendingBody(body).message?.join("\n");
}

/**
 * Reads a `pending` comment body. Only Core's own lines count: the header before the
 * fence and the trailer after it (the whole body when there is no fence,
 * `splitPendingBody`), so a failure message inside the fence cannot fake a code, the
 * temporary sentence or a reset time.
 */
export function readPendingCause(body: string): PendingCause {
  const { header, trailer } = splitPendingBody(body);
  const code = header
    .map((line) => /^- Code: `([A-Z0-9_]+)`$/.exec(line)?.[1])
    .find((value) => value !== undefined);
  const reset = trailer
    .filter((line) => line.startsWith(usageLimitLead))
    .map((line) => /it resets at `([^`]+)`/.exec(line)?.[1])
    .find((value) => value !== undefined);
  const run = header
    .map((line) => /^- Run: (https:\/\/\S+)$/.exec(line)?.[1])
    .find((value) => value !== undefined);
  return {
    code,
    run,
    temporary: trailer.includes(temporarySentence),
    reset,
    fromRepair: header.includes("- Stage: `repair`"),
  };
}

const stopLead = "<!-- nibfin:stop at=";

/**
 * The hidden stop line Core writes right after the marker of a cause comment: when it
 * was written (so every write for a new stop changes the body and its `updated_at`)
 * and, with `facts`, the stop's code, run, temporary flag and reset. Values are
 * URI-encoded, so they hold no space and no `-->`.
 */
export function stopLine(at: Date, facts?: CauseFacts): string {
  const parts = [`${stopLead}${at.toISOString()}`];
  if (facts?.code !== undefined) {
    parts.push(`code=${facts.code}`);
  }
  if (facts?.run !== undefined) {
    parts.push(`run=${encodeURIComponent(facts.run)}`);
  }
  if (facts?.temporary === true) {
    parts.push("temporary=true");
  }
  if (facts?.reset !== undefined) {
    parts.push(`reset=${encodeURIComponent(facts.reset)}`);
  }
  return `${parts.join(" ")} -->`;
}

function decoded(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  try {
    return decodeURIComponent(value);
  } catch {
    return undefined;
  }
}

/** The facts of a stop line as `stopLine` writes it; `undefined` for any other line. */
function parseStopLine(line: string): CauseFacts | undefined {
  const match = /^<!-- nibfin:stop at=\S+((?: [a-z]+=\S+)*) -->$/.exec(line);
  if (match === null) {
    return undefined;
  }
  const fields = new Map(
    match[1]
      .split(" ")
      .filter((part) => part !== "")
      .map((part) => {
        const split = part.indexOf("=");
        return [part.slice(0, split), part.slice(split + 1)];
      }),
  );
  const code = fields.get("code");
  return {
    code: code !== undefined && /^[A-Z0-9_]+$/.test(code) ? code : undefined,
    run: decoded(fields.get("run")),
    temporary: fields.get("temporary") === "true",
    reset: decoded(fields.get("reset")),
  };
}

/** A cause comment: its marker key and its body as stored, marker line included. */
export interface CauseText {
  key: string;
  body: string;
}

/**
 * What Core's own lines of a cause comment say. A `pending` comment is read by
 * `readPendingCause`. A `scope-request` comment also holds the Scope agent's reason
 * and request text, so only its first two lines count: the exact marker, then a stop
 * line, whose facts it returns (a failed write's code, run, temporary flag and reset).
 * Anything from line 3 on is never read, and a comment without that stop line (one
 * written before Core wrote it) has no code. A Scope comment never names the repair
 * stage.
 */
export function readCause(comment: CauseText): PendingCause {
  if (comment.key !== scopeRequestCommentKey) {
    return readPendingCause(comment.body);
  }
  const [marker, line = ""] = comment.body.split("\n");
  const exact = `<!-- nibfin:${scopeRequestCommentKey} -->`;
  const facts = marker === exact ? parseStopLine(line) : undefined;
  return {
    code: facts?.code,
    run: facts?.run,
    temporary: facts?.temporary ?? false,
    reset: facts?.reset,
    fromRepair: false,
  };
}

/** The facts of a stop that a cause comment states, without the stage. */
export type CauseFacts = Omit<PendingCause, "fromRepair">;
