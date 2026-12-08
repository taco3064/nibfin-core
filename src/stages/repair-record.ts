// The repair record and decision comment: the contract gh-nibfin parses (Proposal
// R4.49, R4.51, R9.52). See "Repair stage" in README.md.
import { createHash } from "node:crypto";
import { maxRetries } from "../github/index.ts";
import type { RepairOption } from "./repair-roles.ts";

/** The comment key of the note that asks a person to act (`requestPerson`). */
export const pendingCommentKey = "pending";

/** The comment key of the Scope stage's comment on a request. */
export const scopeRequestCommentKey = "scope-request";

/** The comment key of the repair record (`<!-- nibfin:repair -->`). */
export const repairCommentKey = "repair";

/** What a reader shows for a `pending` Issue (R9.52). */
export type RepairStatus = "repairing" | "waiting-for-choice" | "needs-person";

/**
 * What the repair stage did or is doing for the stop the record covers: `retry`
 * (remove `pending` and dispatch once), `wait` (a usage-limit reset), `advice`
 * (a person acts), and for the repair agent (#778) `agent` (dispatched, working),
 * `rerun` (failed CI jobs re-run; `pending` stays until CI completes), `amend`
 * (the Issue was changed and read back, and `pending` is being removed) and
 * `options` (numbered options to choose from).
 */
export type RepairAction =
  "retry" | "wait" | "advice" | "agent" | "rerun" | "amend" | "options";

/**
 * How often one cause code of one Issue is rerun automatically, not counting the
 * original failure (Proposal R4.42): as often as a GitHub API call is retried.
 */
export const maxAutomaticReruns = maxRetries;

/** The automatic steps the cause `key` already had: its entries in `handled`. */
export function automaticSteps(handled: readonly string[], key: string): number {
  return handled.filter((code) => code === key).length;
}

/** The state line of a repair record. */
export interface RepairState {
  /** `pendingDigest` of the cause comment body the record covers. */
  for: string;
  status: RepairStatus;
  action: RepairAction;
  /**
   * One code per automatic step taken on this Issue, in order: a repeated code is a
   * repeated step.
   */
  handled: readonly string[];
  /** The usage-limit reset the stage waits for (`action=wait`), ISO 8601 UTC. */
  reset?: string;
}

/** The visible lines of a repair record (R4.49). */
export interface RepairText {
  category: string;
  /** One line. */
  reason: string;
  evidence: string;
  done: string;
  advice: string;
  /** Markdown after the R4.49 lines: the options or the follow-up steps (#778). */
  details?: string;
}

const statuses: readonly RepairStatus[] = [
  "repairing",
  "waiting-for-choice",
  "needs-person",
];
const actions: readonly RepairAction[] = [
  "retry",
  "wait",
  "advice",
  "agent",
  "rerun",
  "amend",
  "options",
];

/**
 * The digest that ties a repair record to one `pending` comment: the first 16 hex
 * characters of the SHA-256 of its exact body (UTF-8, as the API returns `body`,
 * marker line included).
 */
export function pendingDigest(body: string): string {
  return createHash("sha256").update(body, "utf8").digest("hex").slice(0, 16);
}

const stateLine = new RegExp(
  "^<!-- nibfin:repair-state for=([0-9a-f]{16}) status=([a-z-]+) action=([a-z]+) " +
    "handled=([A-Z0-9_,]*)(?: reset=([0-9T:.Z-]+))? -->$",
);

/**
 * The record body (without the `repair` marker line): state line, then R4.49 lines,
 * then `details` when given.
 */
export function formatRepairRecord(state: RepairState, text: RepairText): string {
  const reset = state.reset === undefined ? "" : ` reset=${state.reset}`;
  const line =
    `<!-- nibfin:repair-state for=${state.for} status=${state.status} ` +
    `action=${state.action} handled=${state.handled.join(",")}${reset} -->`;
  if (!stateLine.test(line)) {
    throw new TypeError(`Invalid repair state: ${line}`);
  }
  return [
    line,
    "Nibfin's repair stage looked at the latest `pending` stop.",
    "",
    `- Category: ${text.category}`,
    `- Reason: ${text.reason}`,
    `- Evidence: ${text.evidence}`,
    `- Done: ${text.done}`,
    `- Advice: ${text.advice}`,
    ...(text.details === undefined ? [] : ["", text.details.trim()]),
  ].join("\n");
}

/**
 * The state of a repair record from its comment body: the first line after the
 * `repair` marker (or the first line when there is no marker). A missing or
 * unparseable state line, or `action=wait` without `reset`, is no record.
 */
export function parseRepairRecord(body: string): RepairState | undefined {
  const lines = body.split("\n");
  const first = lines[0] === "<!-- nibfin:repair -->" ? lines[1] : lines[0];
  const match = stateLine.exec(first ?? "");
  if (match === null) {
    return undefined;
  }
  const [, digest, status, action, handled, reset] = match;
  if (
    !statuses.includes(status as RepairStatus) ||
    !actions.includes(action as RepairAction) ||
    (action === "wait" && reset === undefined)
  ) {
    return undefined;
  }
  return {
    for: digest,
    status: status as RepairStatus,
    action: action as RepairAction,
    handled: handled === "" ? [] : handled.split(",").filter((code) => code !== ""),
    ...(reset === undefined ? {} : { reset }),
  };
}

/** What a reader needs to say whether a `pending` Issue is being repaired. */
export interface RepairStatusInput {
  hasPendingLabel: boolean;
  /** The current cause comment (`currentCause`): its `body` and `updated_at`. */
  pendingComment: { body: string; updatedAt: string } | null;
  /** `created_at` of the latest `unlabeled` event for the label `pending`. */
  lastUnlabeledPendingAt: string | null;
  /** Nibfin's marked `repair` comment, parsed. */
  record: RepairState | null | undefined;
}

/** Whether a comment changed at `updatedAt` came after `pending` was last removed. */
function changedSince(updatedAt: string, lastUnlabeledPendingAt: string | null) {
  return (
    lastUnlabeledPendingAt === null ||
    Date.parse(updatedAt) > Date.parse(lastUnlabeledPendingAt)
  );
}

/**
 * Whether the cause comment belongs to the current `pending` label: it exists and
 * changed after `pending` was last removed (or `pending` never was).
 */
export function isPendingCurrent(input: RepairStatusInput): boolean {
  const { pendingComment, lastUnlabeledPendingAt } = input;
  return (
    pendingComment !== null &&
    changedSince(pendingComment.updatedAt, lastUnlabeledPendingAt)
  );
}

/** A comment that may explain a `pending` stop: its marker key and `updated_at`. */
export interface CauseCandidate {
  /** `pendingCommentKey` or `scopeRequestCommentKey`. */
  key: string;
  updatedAt: string;
}

/**
 * The comment that explains the current `pending` stop, from Nibfin's marked `pending`
 * and `scope-request` comments (either may be absent): of those changed after
 * `pending` was last removed (any, when it never was), the one changed last; on a tie
 * the `pending` comment, since every flow writes it after a Scope comment for the same
 * stop. `null` when none is current, so an old cause never explains a new stop.
 */
export function currentCause<T extends CauseCandidate>(
  candidates: ReadonlyArray<T | null | undefined>,
  lastUnlabeledPendingAt: string | null,
): T | null {
  let best: T | null = null;
  for (const candidate of candidates) {
    if (candidate == null || !changedSince(candidate.updatedAt, lastUnlabeledPendingAt)) {
      continue;
    }
    const delta =
      best === null ? 1 : Date.parse(candidate.updatedAt) - Date.parse(best.updatedAt);
    if (delta > 0 || (delta === 0 && candidate.key === pendingCommentKey)) {
      best = candidate;
    }
  }
  return best;
}

/** Whether the record covers the current cause comment. */
export function recordApplies(input: RepairStatusInput): boolean {
  return (
    input.hasPendingLabel &&
    isPendingCurrent(input) &&
    input.record != null &&
    input.record.for === pendingDigest(input.pendingComment!.body)
  );
}

/**
 * The option a comment chooses: the `<!-- nibfin:decision option=N -->` marker on its
 * first line, or a body that is only a number once trimmed; otherwise `undefined`.
 */
export function parseDecision(body: string): number | undefined {
  const first = body.split("\n")[0].trim();
  const marked = /^<!-- nibfin:decision option=([1-9][0-9]*) -->$/.exec(first)?.[1];
  const bare = /^[1-9][0-9]*$/.exec(body.trim())?.[0];
  const value = marked ?? bare;
  if (value === undefined) {
    return undefined;
  }
  const option = Number(value);
  return Number.isSafeInteger(option) ? option : undefined;
}

/**
 * Whether a comment was written by a tool rather than typed by a person: its first
 * line is a hidden marker `<!-- <name>:<text> -->`, where the name starts with an
 * ASCII letter or digit and continues with letters, digits, `.`, `_` or `-`, and
 * the text right after the colon is not a space. Tools, Nibfin included, may write
 * with the person's own account, so a leading marker, hidden from the rendered
 * comment, is the only way to tell their comments apart. This covers Nibfin's
 * `<!-- nibfin:<key> -->` and `<!-- nibfin:stop at=… -->` and any other tool's
 * marker without naming it. The Dashboard's decision marker (`<!-- nibfin:decision -->`,
 * optionally with attributes) is the person's decision, not a machine comment. A
 * person's own hidden note such as `<!-- TODO: x -->` (a space after the colon) is
 * not a marker.
 */
export function isMachineComment(body: string): boolean {
  const first = body.split("\n")[0].trim();
  if (/^<!-- nibfin:decision(?: .*)? -->$/.test(first)) {
    return false;
  }
  return /^<!-- [A-Za-z0-9][A-Za-z0-9._-]*:\S.*? -->$/.test(first);
}

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

/** Indents every non-empty line of `text` by three spaces, under a list item. */
export function indent(text: string): string {
  return text
    .trim()
    .split("\n")
    .map((line) => (line === "" ? "" : `   ${line}`))
    .join("\n");
}

/**
 * The `### Options` details of an options record (#778): per option a line
 * `N. **<title>**[ (recommended)]`, then its consequence and `Issue change: <text>`,
 * both indented, so no line inside them starts an option.
 */
export function formatOptions(options: readonly RepairOption[]): string {
  const items = options.map((option, index) =>
    [
      `${index + 1}. **${oneLine(option.title)}**` +
        (option.recommended ? " (recommended)" : ""),
      indent(option.consequence),
      indent(`Issue change: ${option.issueChange}`),
    ].join("\n"),
  );
  return ["### Options", "", ...items].join("\n");
}

/** One option of an options record as `formatOptions` wrote it. */
export interface RecordOption {
  number: number;
  /** Its lines, from `N. **…**` up to the next option or section, trimmed. */
  text: string;
}

const optionStart = /^([1-9][0-9]*)\. \*\*/;

/**
 * The options of a record body: in its `### Options` section, an option starts at a
 * line matching `N. **` and runs to the next such line, a `### ` line or the end.
 * Empty without that section.
 */
export function parseOptions(recordBody: string): RecordOption[] {
  const lines = recordBody.split("\n");
  const start = lines.indexOf("### Options");
  if (start === -1) {
    return [];
  }
  const options: RecordOption[] = [];
  let current: { number: number; lines: string[] } | undefined;
  const close = () => {
    if (current !== undefined) {
      options.push({ number: current.number, text: current.lines.join("\n").trim() });
    }
  };
  for (const line of lines.slice(start + 1)) {
    if (line.startsWith("### ")) {
      break;
    }
    const match = optionStart.exec(line);
    if (match === null) {
      current?.lines.push(line);
      continue;
    }
    close();
    current = { number: Number(match[1]), lines: [line] };
  }
  close();
  return options;
}

/** The record's one-line `- Reason: ` text, or `undefined` without one. */
export function recordReason(recordBody: string): string | undefined {
  return /^- Reason: (.*)$/m.exec(recordBody)?.[1];
}
