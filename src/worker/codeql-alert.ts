// What a `code_scanning_alert` delivery means for the `request` of new CodeQL alerts
// (Proposal R3.80, R3.81): an alert to file, a dismissed one to drop from what waits,
// or nothing. Only the fields the request lists are taken from the payload; the rule's
// description, the alert's message and any code are never read.
import { WorkerError } from "./http.ts";

/** The actions that can file an alert, and the one that withdraws it. */
export const alertActions = [
  "created",
  "appeared_in_branch",
  "reopened",
  "reopened_by_user",
  "closed_by_user",
] as const;

/** An alert as the request lists it; `null` where the delivery does not say. */
export interface Alert {
  number: number;
  url: string | null;
  rule: string | null;
  severity: string | null;
  path: string | null;
  line: number | null;
  /** The commit it was found on, as a hexadecimal SHA in lower case. */
  commit: string | null;
}

export type AlertDelivery =
  | { kind: "raise"; alert: Alert }
  | { kind: "withdraw"; number: number }
  | { kind: "ignore" };

/** The longest text of one value, so that a request holds many alerts. */
const textLimit = 500;

/** The fields of `value` when it is an object, else none. */
const fields = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null ? value as Record<string, unknown> : {};

/** `value` as one line of text, or null when it says nothing. */
function oneLine(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  // Control characters and line separators would start a line of the request.
  const line = value.replace(/[\p{Cc}\u2028\u2029]+/gu, " ").trim();
  return line === "" ? null : line.slice(0, textLimit);
}

function commitOf(value: unknown): string | null {
  return typeof value === "string" && /^([0-9a-f]{40}|[0-9a-f]{64})$/i.test(value)
    ? value.toLowerCase()
    : null;
}

function linkOf(value: unknown): string | null {
  return typeof value === "string" && value.length <= textLimit &&
    /^https:\/\/github\.com\/[^\s<>]*$/.test(value)
    ? value
    : null;
}

/**
 * Reads a delivery of one of `alertActions`. A user's reopening or dismissal names no
 * `ref` and no commit, so those come from the alert's most recent instance.
 */
export function alertOf(payload: unknown): AlertDelivery {
  const { action, ref, commit_oid: oid, alert, repository } = fields(payload);
  const found = fields(alert);
  const { number } = found;
  if (!Number.isSafeInteger(number) || (number as number) <= 0) {
    const message = "The payload names no alert";
    throw new WorkerError(400, "WEBHOOK_PAYLOAD_INVALID", message);
  }
  if (action === "closed_by_user") {
    return { kind: "withdraw", number: number as number };
  }
  const instance = fields(found.most_recent_instance);
  const branch = fields(repository).default_branch;
  const on = typeof ref === "string" && ref !== "" ? ref : instance.ref;
  if (
    fields(found.tool).name !== "CodeQL" ||
    typeof branch !== "string" || on !== `refs/heads/${branch}` ||
    found.state === "dismissed" || found.state === "fixed" ||
    (found.dismissed_at !== undefined && found.dismissed_at !== null)
  ) {
    return { kind: "ignore" };
  }
  const rule = fields(found.rule);
  const location = fields(instance.location);
  const line = location.start_line;
  return {
    kind: "raise",
    alert: {
      number: number as number,
      url: linkOf(found.html_url),
      rule: oneLine(rule.id),
      severity: oneLine(rule.security_severity_level) ?? oneLine(rule.severity),
      path: oneLine(location.path),
      line: Number.isSafeInteger(line) ? line as number : null,
      commit: commitOf(oid) ?? commitOf(instance.commit_sha),
    },
  };
}
