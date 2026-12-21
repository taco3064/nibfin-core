// How a finished host command is read back (Proposal R14.15). The record only says that
// it ended; how it ended is in the runner's result. The outcome and the preview are
// derived on every read, so nothing more is stored and older records read the same way.
import type { Command } from "./command.ts";

type Outcome =
  | "succeeded"
  | "preview_ready"
  | "refused"
  | "failed"
  | "auth_needed"
  | "login_needed"
  | "host_removed";

interface Preview {
  plan?: object;
  /** What to tell the user, and the call that applies the change. */
  next: string;
}

type Fields = Record<string, unknown>;

/** The runner states that are the outcome as they stand. */
const unsuccessful = ["refused", "failed", "auth_needed", "login_needed"] as const;

const isFields = (value: unknown): value is Fields =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * The object in a plan run's `output` that holds the plan, if there is one; an upgrade
 * nests it under `upgrade`, next to the extension's line. The host sends `output`, so
 * any other form means there is no plan. A plan alone is not enough: it needs a
 * confirmation to ask for, or a result when there is nothing to apply.
 */
function planHolder({ command }: Command, output: unknown): Fields | undefined {
  const nested = isFields(output) ? output.upgrade : undefined;
  const holder = command === "upgrade" ? nested : output;
  if (!isFields(holder) || !isFields(holder.plan)) {
    return undefined;
  }
  const previews = holder.code === "confirmation_required" || "result" in holder;
  return previews ? holder : undefined;
}

/**
 * What follows a preview. Removing a provider and serving an installation are applied
 * with `mode: apply`; the upgrade and job count tools take no mode, so calling them
 * again runs the change.
 */
function nextStep({ command }: Command, confirm: boolean): string {
  const takesMode = command === "remove_provider" || command === "serve_installation";
  const call = "the same tool again with the same values and " +
    (takesMode ? "mode apply" : "no mode");
  if (confirm) {
    return "This is a preview; nothing has changed yet. Show the plan to the user. " +
      `After they confirm, call ${call}${takesMode ? "." : "; it then runs at once."}`;
  }
  return "This is a preview; nothing has changed, and there is nothing to confirm. " +
    `Tell the user so. Applying it would mean calling ${call}, which is not needed.`;
}

/** The preview a successful plan run holds, and its result without the CLI's refusal. */
function previewOf(command: Command, result: Fields) {
  const holder = planHolder(command, result.output);
  if (holder === undefined && result.code !== "no_stations") {
    return undefined;
  }
  const confirm = holder?.code === "confirmation_required";
  const preview: Preview = {
    plan: holder?.plan as object | undefined,
    next: nextStep(command, confirm),
  };
  if (!confirm) {
    return { preview, result };
  }
  // The CLI asks for a flag that no tool takes; `next` says what to do instead.
  const kept = { ...holder };
  delete kept.code;
  delete kept.message;
  const output = command.command === "upgrade"
    ? { ...(result.output as Fields), upgrade: kept }
    : kept;
  return { preview, result: { ...result, output } };
}

/** A finished command's outcome, its preview if it is one, and the result to show. */
export function commandOutcome(
  command: Command,
  result: Fields,
): { outcome: Outcome; preview?: Preview; result: Fields } {
  if (result.state === "host_revoked") {
    return { outcome: "host_removed", result };
  }
  if (result.state !== "done") {
    const outcome = unsuccessful.find((state) => state === result.state) ?? "failed";
    return { outcome, result };
  }
  if (command.mode === "apply") {
    return { outcome: "succeeded", result };
  }
  // Without a preview there is nothing the user could confirm.
  const found = previewOf(command, result);
  return found === undefined
    ? { outcome: "failed", result }
    : { outcome: "preview_ready", ...found };
}
