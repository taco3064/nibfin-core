// The one definition of `offlineRequeueMinutes` in `.nibfin/settings.json`: how long a
// host may stay offline before the Nibfin Worker takes its job back (Proposal R4.23,
// R7.14). Core's config check and the Worker both use it, so it imports nothing from
// Node, which the Worker bundle does not run on.
import { isRecord } from "../agent/json.ts";

export const offlineRequeueKey = "offlineRequeueMinutes";

/** The limit of a repository that sets none, or an invalid one. */
export const defaultOfflineRequeueMinutes = 60;

/** Why a repository's setting cannot be used; the default applies instead. */
export type OfflineRequeueProblem =
  | "OFFLINE_REQUEUE_INVALID"
  | "CONFIG_NOT_JSON"
  | "CONFIG_NOT_OBJECT"
  | "CONFIG_NOT_FILE"
  | "CONFIG_TOO_LARGE"
  | "CONFIG_MOVED";

export type OfflineRequeueSetting =
  | { minutes: number }
  | { problem: OfflineRequeueProblem };

/**
 * The setting in the text of `.nibfin/settings.json`: its minutes, the default when the
 * key is absent, or what is wrong. No other key is looked at, so another mistake in the
 * file does not disable the setting. Nothing of the file is repeated, not even in the
 * message of a parse error, which quotes its input.
 */
export function offlineRequeueOf(text: string): OfflineRequeueSetting {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { problem: "CONFIG_NOT_JSON" };
  }
  if (!isRecord(value)) {
    return { problem: "CONFIG_NOT_OBJECT" };
  }
  if (!Object.hasOwn(value, offlineRequeueKey)) {
    return { minutes: defaultOfflineRequeueMinutes };
  }
  const minutes = value[offlineRequeueKey];
  return typeof minutes === "number" && Number.isSafeInteger(minutes) && minutes >= 1
    ? { minutes }
    : { problem: "OFFLINE_REQUEUE_INVALID" };
}
