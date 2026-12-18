// The wait limit of a workflow stage's execution (Proposal R3.79). No timer exists, so
// it is checked by the pass that another event started, and the pass tells the Worker
// when the next one is worth it.
import { timeoutMinutesOf } from "../config/delivery.ts";
import { cancelWorkflowRun } from "../github/index.ts";
import { describeFailure } from "../stages/index.ts";
import { type Base, lookAgainIn, mark, type Pass } from "./pass.ts";
import { describeProgress, type Marks } from "./round.ts";

const minute = 60 * 1000;

/** How long a cancelled run may still go on before it is cancelled by force. */
const forceAfterMinutes = 5;

/**
 * Cancels run `runId`. A cancel that fails is only logged: a superseded run's result no
 * longer counts, and a run past its limit is cancelled again at the next check.
 */
export async function cancel(
  base: Base,
  runId: number,
  options: { force?: boolean } = {},
): Promise<void> {
  try {
    await cancelWorkflowRun(base.client, base.repo, runId, options);
    base.log(`Cancelled run ${runId}, or it had already completed`);
  } catch (error) {
    base.log(`Run ${runId} was not cancelled: ${describeFailure(error)}`);
  }
}

/** Whether the execution recorded at `since` has had the whole limit of its stage. */
export function pastLimit(pass: Pass, since: string): boolean {
  return pass.now() - Date.parse(since) >= timeoutMinutesOf(pass.step) * minute;
}

/** Has the Worker look again when the rest of the limit counted from `since` is over. */
export async function lookAgainAtLimit(pass: Pass, since: string): Promise<void> {
  const left = Date.parse(since) + timeoutMinutesOf(pass.step) * minute - pass.now();
  await lookAgainIn(pass, Math.max(1, Math.ceil(left / minute)));
}

/**
 * Checks the limit of the run that is not completed, whose execution the status written
 * at `since` records. One past its limit is marked and cancelled; its completion wakes
 * the pass that judges it. One that goes on after its cancel is cancelled again, by
 * force once it had the time to end.
 */
export async function watchLimit(
  pass: Pass,
  { runId, again, timeout }: { runId: number } & Marks,
  since: string,
): Promise<void> {
  if (timeout) {
    const force = pass.now() - Date.parse(since) >= forceAfterMinutes * minute;
    await cancel(pass, runId, { force });
  } else if (pastLimit(pass, since)) {
    // Written before the cancel, so that a redone pass knows why the run ends.
    const marks: Marks = { again, timeout: true };
    await mark(pass, {
      state: "pending",
      description: describeProgress(pass.step, runId, marks),
      targetUrl: pass.runUrl,
    });
    pass.log(`${pass.step.stage}: run ${runId} passed its limit`);
    await cancel(pass, runId);
  } else {
    pass.log(`${pass.step.stage}: run ${runId} is not completed yet`);
    await lookAgainAtLimit(pass, since);
    return;
  }
  await lookAgainIn(pass, forceAfterMinutes);
}
