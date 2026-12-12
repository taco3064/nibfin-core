import { type ActingClient, IssueClosedError, type IssueRef } from "../github/index.ts";
import { describeFailure, type PendingStage, requestPerson } from "../stages/index.ts";
import { MemoryExhaustedError, memoryExit } from "../stages/pending.ts";

export { describeFailure };

export interface OutputStream {
  write(text: string): unknown;
}

export interface CliIo {
  stdout: OutputStream;
  stderr: OutputStream;
}

/**
 * Prints a failure to stderr. For an Issue closed during the Job, the error it
 * replaced is printed first, so the Job log keeps it.
 */
export function printFailure(io: CliIo, error: unknown): void {
  if (error instanceof IssueClosedError && error.cause !== undefined) {
    printFailure(io, error.cause);
  }
  io.stderr.write(`nibfin: ${describeFailure(error)}\n`);
}

/** Reads how many processes of the job's container ran out of memory. */
export type ReadOomKills = () => Promise<number>;

/** The outputs of the commands that already put the memory cause on an Issue. */
const toldMemoryCause = new WeakSet<CliIo>();

/**
 * The cause to report for `error`: when the system ended a process of the job for lack
 * of memory, that, with `error` as its cause (Proposal R6.35); otherwise `error`. An
 * Issue closed during the Job stays the cause (Proposal R4.64).
 */
export async function memoryCause(
  error: unknown,
  oomKills: ReadOomKills,
): Promise<unknown> {
  if (error instanceof IssueClosedError) {
    return error;
  }
  return (await oomKills()) > 0 ? new MemoryExhaustedError(error) : error;
}

/**
 * The exit code of a job command that ended with `code`. A failed one whose container
 * lost a process for lack of memory exits `memoryExit`, which is all a verification
 * stage's container can tell nibfin-host, and says why unless `askPerson` already put
 * that cause on an Issue. One that succeeded anyway only logs it.
 */
export async function memoryAwareExit(
  io: CliIo,
  code: number,
  oomKills: ReadOomKills,
): Promise<number> {
  if ((await oomKills()) === 0) {
    return code;
  }
  if (code === 0) {
    io.stdout.write(
      "The system ended a process of this job for lack of memory; the job still " +
        "succeeded\n",
    );
    return code;
  }
  if (!toldMemoryCause.has(io)) {
    printFailure(io, new MemoryExhaustedError(code));
  }
  return memoryExit;
}

/**
 * After a failure for a known Issue: sets `pending` with its comment, naming `stage`
 * when given. When that write fails too (GitHub unreachable), the job's failure is the
 * only record. Returns the Job's cause: `error`, or the `IssueClosedError` of an Issue
 * closed during the Job, to which nothing is written (Proposal R4.64).
 */
export async function askPerson(
  io: CliIo,
  client: ActingClient,
  issue: IssueRef,
  error: unknown,
  url: string | undefined,
  stage?: PendingStage,
): Promise<unknown> {
  if (error instanceof IssueClosedError) {
    return error;
  }
  const name = `${issue.owner}/${issue.repo}#${issue.number}`;
  try {
    await requestPerson(client, issue, error, url, stage);
    io.stdout.write(`Added pending to ${name}\n`);
    if (error instanceof MemoryExhaustedError) {
      toldMemoryCause.add(io);
    }
  } catch (failure) {
    if (failure instanceof IssueClosedError) {
      printFailure(io, failure);
      return failure;
    }
    io.stderr.write(`nibfin: could not add pending: ${describeFailure(failure)}\n`);
  }
  return error;
}
