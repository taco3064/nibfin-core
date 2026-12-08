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
 * What a pending status says: the stage, and whether its run is not known yet, is
 * known, or its round was left unfinished because the default branch moved on.
 */
export type Progress =
  | { stage: VerifyStageName; kind: "dispatching" | "superseded" }
  | { stage: VerifyStageName; kind: "run"; runId: number };

/** The longest workflow file name a status description keeps. */
const fileLimit = 90;

/** The file name as a status description holds it, short enough for GitHub. */
export function shortFile(file: string): string {
  return file.length > fileLimit ? `${file.slice(0, fileLimit)}…` : file;
}

/** The pending description: `<stage> <file>: dispatching` or `…: run <id>`. */
export function describeProgress(step: LineStep, runId?: number): string {
  const state = runId === undefined ? "dispatching" : `run ${runId}`;
  return `${step.stage} ${shortFile(step.workflow)}: ${state}`;
}

/**
 * The pending description of a round left for the newer commit `head`:
 * `<stage> <file>: superseded by <short sha>`.
 */
export function describeSuperseded(step: LineStep, head: string): string {
  return `${step.stage} ${shortFile(step.workflow)}: superseded by ${head.slice(0, 7)}`;
}

/** The progress a description states; `undefined` for any other text. */
export function parseProgress(description: string): Progress | undefined {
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
