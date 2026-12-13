// Which Issue title a job may carry to `/live`: Core, the host relay and the Worker
// each check it with this one rule. It imports nothing, so all three can use it.

/** The longest Issue title a job keeps; GitHub allows no longer one. */
const maxTitle = 256;

/**
 * `value` when it is a title a job keeps: a string that is not blank and at most 256
 * characters long. It stays untrusted text.
 */
export function usableTitle(value: unknown): string | undefined {
  const usable = typeof value === "string" && value.trim() !== "" &&
    value.length <= maxTitle;
  return usable ? value : undefined;
}
