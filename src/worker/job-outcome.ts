// What a Job result means to the views and the usage counts (Proposal R4.58), in one
// place so that they cannot tell it differently.

export type JobOutcome = "succeeded" | "stopped" | "failed";

/**
 * `success` succeeded. `ISSUE_CLOSED` stopped because the Job's Issue was closed while
 * it ran, which is not a failure. Every other result is a failure.
 */
export function outcomeOf(result: string): JobOutcome {
  if (result === "success") {
    return "succeeded";
  }
  return result === "ISSUE_CLOSED" ? "stopped" : "failed";
}
