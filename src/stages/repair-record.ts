// The repair record and decision comment as Core reads and writes them. Their text lives
// in `repair-format.ts`, which the Nibfin Worker shares; this module adds what needs
// Node or the GitHub client. See "Repair stage" in README.md.
import { createHash } from "node:crypto";
import { maxRetries } from "../github/index.ts";
import { recordCovers, type RepairStatusInput } from "./repair-format.ts";

export {
  currentCause,
  formatOptions,
  formatRepairRecord,
  indent,
  isMachineComment,
  isPendingCurrent,
  normalize,
  parseDecision,
  parseOptions,
  parseRepairRecord,
  pendingCommentKey,
  recordReason,
  type RepairAction,
  repairCommentKey,
  type RepairState,
  type RepairStatus,
  type RepairStatusInput,
  type RepairText,
  scopeRequestCommentKey,
} from "./repair-format.ts";

/**
 * How often one cause code of one Issue is rerun automatically, not counting the
 * original failure (Proposal R4.42): as often as a GitHub API call is retried.
 */
export const maxAutomaticReruns = maxRetries;

/** The automatic steps the cause `key` already had: its entries in `handled`. */
export function automaticSteps(handled: readonly string[], key: string): number {
  return handled.filter((code) => code === key).length;
}

/**
 * The digest that ties a repair record to one `pending` comment: the first 16 hex
 * characters of the SHA-256 of its exact body (UTF-8, as the API returns `body`,
 * marker line included).
 */
export function pendingDigest(body: string): string {
  return createHash("sha256").update(body, "utf8").digest("hex").slice(0, 16);
}

/** Whether the record covers the current cause comment. */
export function recordApplies(input: RepairStatusInput): boolean {
  return (
    input.pendingComment !== null &&
    recordCovers(input, pendingDigest(input.pendingComment.body))
  );
}
