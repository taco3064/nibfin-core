// What a failed stage's `request` says about its two executions (Proposal R3.66): the
// run or job of each one that exists, and why one that does not could not be started.
import { timeoutMinutesOf } from "../config/delivery.ts";
import { findDispatchedRun } from "../github/index.ts";
import { type Pass, stageHistory, type StageStatus } from "./pass.ts";
import { type Failure, noteLines, type Unstarted } from "./request.ts";

/** One execution's entry: a line, or why it could not be started. */
type Entry = string | Unstarted;

const logged = "its error is in that verification job's log";
const startFailed = "The start failed or could not be confirmed";

const stopped = (pass: Pass) =>
  ` (stopped by the limit of ${timeoutMinutesOf(pass.step)} minutes)`;

/** The entries of a `run` stage: a job each, or a refused request. */
function jobEntries(
  pass: Pass,
  failure: Failure,
  history: readonly StageStatus[],
): [Entry, Entry] {
  const jobs = new Map<string, { at: number; entry: string }>();
  history.forEach(({ progress }, at) => {
    if (progress.kind === "failed") {
      const { jobId, code } = progress;
      const limit = code === "JOB_TIMED_OUT" ? stopped(pass) : "";
      const entry = `job ${jobId}: \`nibfin host log ${jobId}\`${limit}`;
      jobs.set(jobId, { at: jobs.get(jobId)?.at ?? at, entry });
    }
  });
  const refused = (which: string): Unstarted =>
    ({ text: `The request for ${which} was refused; ${logged}` });
  const [one, ...others] = [...jobs.values()];
  const two = others.at(-1);
  if (one === undefined) {
    return [
      failure.first ?? refused("the job"),
      failure.second ?? refused("the job"),
    ];
  }
  if (two !== undefined) {
    return [one.entry, two.entry];
  }
  // A stage queued a second time before its only job failed never got a first one.
  const firstRefused = history.slice(0, one.at).some(({ progress }) =>
    progress.kind === "queued" && progress.again === "rerun");
  return firstRefused
    ? [refused("the first job"), one.entry]
    : [one.entry, failure.second ?? refused("the second job")];
}

/**
 * The page of a run the first dispatch of a restarted stage started after all: one
 * created between the two dispatches, when GitHub lists it now.
 */
async function firstRunPage(pass: Pass, history: readonly StageStatus[]) {
  const { client, repo, branch, step } = pass;
  const times = [undefined, "restart"].map((again) => history.find(({ progress }) =>
    progress.kind === "dispatching" && progress.again === again)?.createdAt);
  const [t1, t2] = times;
  if (t1 === undefined || t2 === undefined) {
    return undefined;
  }
  const find = (since: string) =>
    findDispatchedRun(client, repo, step.workflow!, branch, since);
  try {
    const early = await find(t1);
    const late = await find(t2);
    return early?.runId === late?.runId ? undefined : early?.htmlUrl;
  } catch {
    return undefined;
  }
}

/** The entries of a workflow stage, and what else must be said about its start. */
async function runEntries(
  pass: Pass,
  failure: Failure,
  history: readonly StageStatus[],
): Promise<{ entries: [Entry, Entry]; note?: string }> {
  const runs = history.flatMap(({ progress, targetUrl }) =>
    progress.kind === "run" ? [{ ...progress, targetUrl }] : []);
  const last = runs.at(-1);
  if (last === undefined) {
    return { entries: [failure.first!, failure.second!] };
  }
  const url = pass.runUrl ?? last.targetUrl;
  const page = (attempt?: number) => {
    if (url === undefined) {
      return `run ${last.runId}`;
    }
    return attempt === undefined ? url : `${url}/attempts/${attempt}`;
  };
  const restarted = runs.some(({ again }) => again === "restart");
  const rerun = runs.some(({ again }) => again === "rerun");
  // By the mark of the execution's statuses: none for a first run that was dispatched.
  const limited = (mark?: "rerun" | "restart") =>
    runs.some(({ again, timeout }) => timeout && again === mark) ? stopped(pass) : "";
  const attempt = ("attempt" in failure ? failure.attempt : undefined) ?? 2;
  if (restarted && !rerun) {
    const found = await firstRunPage(pass, history);
    const link = found === undefined ? "" : ` (${found})`;
    return {
      entries: [`${startFailed}; ${logged}${link}`, `${page()}${limited("restart")}`],
    };
  }
  const first = failure.first === undefined
    ? `${page(1)}${limited(restarted ? "restart" : undefined)}`
    : { ...failure.first, text: `${failure.first.text}: ${page()}` };
  const second = failure.second ?? `${page(attempt)}${limited("rerun")}`;
  return {
    entries: [first, second],
    ...(restarted
      ? { note: "The first start of the stage also failed or could not be confirmed." }
      : {}),
  };
}

/**
 * The request's section on the two executions of the failed stage; empty for a failure
 * that is not one of the stage's executions, and when the statuses cannot be read.
 */
export async function executionLines(pass: Pass, failure: Failure): Promise<string[]> {
  const history = await stageHistory(pass).catch(() => undefined);
  if (failure.outsideStage || history === undefined) {
    return [];
  }
  const { entries, note } = pass.step.workflow === undefined
    ? { entries: jobEntries(pass, failure, history), note: undefined }
    : await runEntries(pass, failure, history);
  return [
    "",
    "Executions of the stage:",
    ...entries.flatMap((entry, index) => {
      const name = index === 0 ? "First" : "Second";
      return typeof entry === "string"
        ? [`- ${name}: ${entry}`]
        : [`- ${name}: ${entry.text}`, ...noteLines(entry)];
    }),
    ...(note === undefined ? [] : ["", note]),
  ];
}
