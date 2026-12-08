// Which verification line a repository has, shared by the `route --sha` wake and the
// verify job so the two cannot disagree.
import type { Delivery } from "../config/delivery.ts";

/** The stages in the order they run (Proposal R3.62). */
export const stageOrder = ["test", "deploy", "e2e"] as const;

export type VerifyStageName = (typeof stageOrder)[number];

/** One stage of the line: the workflow file that GitHub runs for it. */
export interface LineStep {
  stage: VerifyStageName;
  workflow: string;
}

/**
 * The declared stages of a repository's verification line, in order, or why there is
 * none to run. A line with a `run` stage runs no round at all, so that a declared stage
 * that did not run is never reported as verified.
 */
export function workflowLine(
  delivery: Delivery,
): { steps: LineStep[] } | { skip: string } {
  if (delivery.mode === "traditional") {
    return { skip: "traditional delivery has no verification line" };
  }
  const { stages } = delivery;
  if (stages === undefined) {
    return { skip: "no verify stage is declared" };
  }
  const steps: LineStep[] = [];
  for (const stage of stageOrder) {
    const step = stages[stage];
    if (step === undefined) {
      continue;
    }
    if (!("workflow" in step)) {
      return { skip: `the ${stage} stage uses run, which is not supported yet` };
    }
    steps.push({ stage, workflow: step.workflow });
  }
  return { steps };
}
