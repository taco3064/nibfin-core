// Where a verification round stands, derived from the App's `Nibfin · verify` statuses
// on every run of the job and never stored (Proposal R1.11).
import {
  type ActingClient,
  listCommits,
  readOwnVerifyStatuses,
  type Repo,
  type VerifyStatus,
} from "../github/index.ts";
import { type LineStep, stageOrder, type VerifyStageName } from "./line.ts";

/**
 * What a pending status says: the stage, and where it stands. A workflow stage's run is
 * not known yet or is known; a `run` stage was requested from the Worker (`queued`) or
 * a host job `passed` or `failed` it. Either kind of round may have been left
 * unfinished because the default branch moved on (`superseded`).
 */
export type Progress =
  | { stage: VerifyStageName; kind: "dispatching" | "superseded" | "queued" }
  | { stage: VerifyStageName; kind: "run"; runId: number }
  | { stage: VerifyStageName; kind: "passed"; jobId: string }
  | {
    stage: VerifyStageName;
    kind: "failed";
    jobId: string;
    code: string;
    exit?: number;
  };

/** The longest workflow file name a status description keeps. */
const fileLimit = 90;

/** The file name as a status description holds it, short enough for GitHub. */
export function shortFile(file: string): string {
  return file.length > fileLimit ? `${file.slice(0, fileLimit)}…` : file;
}

/**
 * What a description or a request title names a stage by: its workflow file, or the
 * literal `run` for a command, which no workflow file name (`.yml`) can be.
 */
export function stepName(step: LineStep): string {
  return step.workflow === undefined ? "run" : shortFile(step.workflow);
}

/** The pending description: `<stage> <file>: dispatching` or `…: run <id>`. */
export function describeProgress(step: LineStep, runId?: number): string {
  const state = runId === undefined ? "dispatching" : `run ${runId}`;
  return `${step.stage} ${stepName(step)}: ${state}`;
}

/** The pending description of a `run` stage requested from the Worker. */
export function describeQueued(stage: VerifyStageName): string {
  return `${stage} run: queued`;
}

/** How a host job ended a `run` stage: no `code` means its command passed. */
export interface StageResult {
  jobId: string;
  code?: string;
  /** The command's exit code, when it ran and failed. */
  exit?: number;
}

/** The pending description a host writes on the target for a `run` stage. */
export function describeResult(
  stage: VerifyStageName,
  { jobId, code, exit }: StageResult,
): string {
  const result = code === undefined
    ? "passed"
    : `failed ${code}${exit === undefined ? "" : ` (exit ${exit})`}`;
  return `${stage} run: job ${jobId} ${result}`;
}

/**
 * The pending description of a round left for the newer commit `head`:
 * `<stage> <file>: superseded by <short sha>`.
 */
export function describeSuperseded(step: LineStep, head: string): string {
  return `${step.stage} ${stepName(step)}: superseded by ${head.slice(0, 7)}`;
}

/** The progress of a `run` stage; `undefined` for any other text. */
function parseRunStage(description: string): Progress | undefined {
  const ended = "job ([0-9a-f-]{36}) (?:passed|failed (\\S+)(?: \\(exit (\\d+)\\))?)";
  const match = new RegExp(`^(\\S+) run: (?:queued|${ended})$`).exec(description);
  const stage = stageOrder.find((name) => name === match?.[1]);
  if (match === null || stage === undefined) {
    return undefined;
  }
  const [, , jobId, code, exit] = match;
  if (jobId === undefined) {
    return { stage, kind: "queued" };
  }
  if (code === undefined) {
    return { stage, kind: "passed", jobId };
  }
  const failed = { stage, kind: "failed" as const, jobId, code };
  return exit === undefined ? failed : { ...failed, exit: Number(exit) };
}

/** The progress a description states; `undefined` for any other text. */
export function parseProgress(description: string): Progress | undefined {
  const hostStage = parseRunStage(description);
  if (hostStage !== undefined) {
    return hostStage;
  }
  const match = /^(\S+) .+: (?:dispatching|run ([1-9]\d*)|(superseded) by \S+)$/
    .exec(description);
  const stage = stageOrder.find((name) => name === match?.[1]);
  if (match === null || stage === undefined) {
    return undefined;
  }
  if (match[2] !== undefined) {
    return { stage, kind: "run", runId: Number(match[2]) };
  }
  return { stage, kind: match[3] === undefined ? "dispatching" : "superseded" };
}

export type Round =
  /**
   * A round that starts now on `target`. `superseded` is the round it replaces when
   * that one was left unfinished, with the status that says so.
   */
  | {
    kind: "new";
    target: string;
    superseded?: { target: string; newest: VerifyStatus };
  }
  /**
   * The round on `target` is not over; `newest` is its pending status. It is
   * `behind` when the head has moved on from `target`.
   */
  | { kind: "continue"; target: string; newest: VerifyStatus; behind: boolean }
  /** The head already has its result. */
  | { kind: "done"; target: string; state: string };

/**
 * The current round, from the newest commit (the first page listed from `head`) that
 * has an own status: a pending one is not over, even behind the head, unless it says
 * the round was superseded; after a finished or superseded one a new round starts on
 * the head.
 */
export async function findRound(
  client: ActingClient,
  repo: Repo,
  head: string,
): Promise<Round> {
  for (const { sha } of await listCommits(client, repo, head)) {
    const newest = (await readOwnVerifyStatuses(client, repo, sha)).at(0);
    if (newest === undefined) {
      continue;
    }
    if (newest.state === "pending") {
      return parseProgress(newest.description)?.kind === "superseded"
        ? { kind: "new", target: head, superseded: { target: sha, newest } }
        : { kind: "continue", target: sha, newest, behind: sha !== head };
    }
    return sha === head
      ? { kind: "done", target: sha, state: newest.state }
      : { kind: "new", target: head };
  }
  return { kind: "new", target: head };
}
