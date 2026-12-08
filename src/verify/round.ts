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

/** What a pending status says: the stage and whether its run is known yet. */
export type Progress =
  | { stage: VerifyStageName; kind: "dispatching" }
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

/** The progress a description states; `undefined` for any other text. */
export function parseProgress(description: string): Progress | undefined {
  const match = /^(\S+) .+: (?:dispatching|run ([1-9]\d*))$/.exec(description);
  const stage = stageOrder.find((name) => name === match?.[1]);
  if (match === null || stage === undefined) {
    return undefined;
  }
  return match[2] === undefined
    ? { stage, kind: "dispatching" }
    : { stage, kind: "run", runId: Number(match[2]) };
}

export type Round =
  /** A round that starts now on `target`. */
  | { kind: "new"; target: string }
  /** The round on `target` is not over; `newest` is its pending status. */
  | { kind: "continue"; target: string; newest: VerifyStatus }
  /** The head already has its result. */
  | { kind: "done"; target: string; state: string };

/**
 * The current round, from the newest commit (the first page listed from `head`) that
 * has an own status: a pending one continues, even behind the head; after a finished
 * one a new round starts on a newer head.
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
      return { kind: "continue", target: sha, newest };
    }
    return sha === head
      ? { kind: "done", target: sha, state: newest.state }
      : { kind: "new", target: head };
  }
  return { kind: "new", target: head };
}
