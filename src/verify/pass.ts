// What the parts of one verification pass share: the round being moved, the write of its
// status and the word to the Worker about when to look again.
import {
  type ActingClient,
  readOwnVerifyStatuses,
  type Repo,
  writeVerifyStatus,
} from "../github/index.ts";
import { describeFailure } from "../stages/index.ts";
import type { LineStep, VerifyStage } from "./line.ts";
import { parseProgress, type Progress } from "./round.ts";

/** The wake of one `run` stage's job, sent through the Worker. */
export type RequestStage = (stage: VerifyStage) => Promise<void>;

/**
 * Asks the Worker to queue a pass once `minutes` have passed and it handles another
 * event, as no timer exists (Proposal R1.15, R3.79).
 */
export type RequestLimit = (minutes: number) => Promise<void>;

/** What every round of a pass shares. */
export interface Base {
  client: ActingClient;
  repo: Repo;
  branch: string;
  steps: readonly LineStep[];
  /** Asks the Worker to queue the job of a `run` stage. */
  requestStage: RequestStage;
  requestLimit: RequestLimit;
  /** The time in epoch milliseconds. */
  now: () => number;
  log: (line: string) => void;
}

/** The round being moved: where, on what, and the stage it is at. */
export interface Pass extends Base {
  target: string;
  step: LineStep;
  /** The page of the current stage's run, once it has one. */
  runUrl: string | undefined;
}

/**
 * A status write that failed. It cannot be reported through the round itself, so the
 * job fails with its cause and the target keeps the status it has.
 */
export class StatusUnwritten extends Error {
  constructor(cause: unknown) {
    super("The verification status could not be written", { cause });
  }
}

export async function mark(
  pass: Pass,
  status: Parameters<typeof writeVerifyStatus>[3],
) {
  try {
    return await writeVerifyStatus(pass.client, pass.repo, pass.target, status);
  } catch (error) {
    throw new StatusUnwritten(error);
  }
}

/** A limit the Worker does not take is only logged: GitHub's own job limit remains. */
export async function lookAgainIn(pass: Pass, minutes: number): Promise<void> {
  try {
    await pass.requestLimit(minutes);
  } catch (error) {
    pass.log(`The Worker did not take the stage's limit: ${describeFailure(error)}`);
  }
}

/** One status of the current stage, with what it says. */
export interface StageStatus {
  progress: Progress;
  createdAt: string;
  targetUrl: string | undefined;
}

/** The target's statuses of the current stage, oldest first. */
export async function stageHistory(pass: Pass): Promise<StageStatus[]> {
  const { client, repo, target, step } = pass;
  const statuses = await readOwnVerifyStatuses(client, repo, target);
  return statuses.toReversed().flatMap(({ description, createdAt, targetUrl }) => {
    const progress = parseProgress(description);
    return progress?.stage === step.stage
      ? [{ progress, createdAt, targetUrl }]
      : [];
  });
}
