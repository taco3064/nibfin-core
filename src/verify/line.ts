// Which verification line a repository has, shared by the `route --sha` wake and the
// verify job so the two cannot disagree.
import type { Delivery } from "../config/delivery.ts";

/** The stages in the order they run (Proposal R3.62). */
export const stageOrder = ["test", "deploy", "e2e"] as const;

export type VerifyStageName = (typeof stageOrder)[number];

/**
 * One stage of the line: the workflow file GitHub runs for it, or the command a
 * Nibfin station runs for it in a verification place (R7.15).
 */
export type LineStep = { stage: VerifyStageName; timeoutMinutes?: number } & (
  | { workflow: string; run?: never }
  | { run: string; workflow?: never }
);

/** The stage a host runs for the line, and the commit it verifies. */
export interface VerifyStage {
  stage: Exclude<VerifyStageName, "deploy">;
  target: string;
  /** How long its job may run; a job without it has no limit. */
  timeoutMinutes?: number;
}

/**
 * The `{stage, target}` of a wake or job that runs one stage on a host, with its
 * `timeoutMinutes` when that is a positive integer, and no other field; `undefined`
 * when `value` is no such pair. `deploy` is never run on a host.
 */
export function verifyStageOf(value: unknown): VerifyStage | undefined {
  const { stage, target, timeoutMinutes } = (typeof value === "object" &&
    value !== null
    ? value
    : {}) as { stage?: unknown; target?: unknown; timeoutMinutes?: unknown };
  if (!((stage === "test" || stage === "e2e") &&
    typeof target === "string" && /^[0-9a-f]{40}$/.test(target))) {
    return undefined;
  }
  return Number.isSafeInteger(timeoutMinutes) && (timeoutMinutes as number) >= 1
    ? { stage, target, timeoutMinutes: timeoutMinutes as number }
    : { stage, target };
}

/**
 * The declared stages of a repository's verification line, in order, or why there is
 * none to run.
 */
export function verificationLine(
  delivery: Delivery,
): { steps: LineStep[] } | { skip: string } {
  if (delivery.mode === "traditional") {
    return { skip: "traditional delivery has no verification line" };
  }
  const { stages } = delivery;
  if (stages === undefined) {
    return { skip: "no verify stage is declared" };
  }
  const steps = stageOrder.flatMap((stage): LineStep[] => {
    const step = stages[stage];
    return step === undefined ? [] : [{ stage, ...step }];
  });
  return { steps };
}
