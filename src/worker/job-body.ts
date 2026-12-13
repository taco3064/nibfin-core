// The checks of what a request says about a job, which need nothing but the request's
// body: the wake of `POST /jobs` and the result of a finished job.
import { WorkerError } from "./http.ts";
import { isStage, type Wake } from "./queue.ts";
import { repoName } from "./registry.ts";
import { verifyStageOf } from "../verify/line.ts";
import { usableTitle } from "../route/issue-title.ts";

/** Reasons and results: short codes in a safe character set. */
const codePattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

function isCode(value: unknown): value is string {
  return typeof value === "string" && codePattern.test(value);
}

function invalidJob(message: string): WorkerError {
  return new WorkerError(400, "JOB_INVALID", message);
}

/** The result a host reports for a finished job. */
export function jobResult(result: unknown): string {
  if (!isCode(result)) {
    throw invalidJob("result is not a short code");
  }
  return result;
}

/**
 * The wake a `POST /jobs` body asks for, with the Issue's title when it names an Issue
 * and carries one a job keeps; any other title is ignored. Whether the Worker serves its
 * repository and first Assignee is for the caller to check.
 */
export function wakeOfBody(body: Record<string, unknown>): Wake {
  const parts = typeof body.repo === "string" ? body.repo.split("/") : [];
  if (parts.length !== 2) {
    throw invalidJob("repo is not <owner>/<name>");
  }
  const repo = repoName(parts[0], parts[1]);
  const { issue, stage, reason, assignee } = body;
  // A verify wake is of the repository, so it names nothing else but the stage a
  // host is to run.
  const verify = stage === "verify";
  if (verify && [issue, reason, assignee].some((value) => value !== undefined)) {
    throw invalidJob("a verify wake names no Issue, reason or assignee");
  }
  const verifyStage = verifyStageOf(body.verifyStage);
  if (body.verifyStage !== undefined && !(verify && verifyStage !== undefined)) {
    throw invalidJob("verifyStage is not a stage of a verify wake");
  }
  if (!verify && !(Number.isSafeInteger(issue) && (issue as number) > 0)) {
    throw invalidJob("issue is not a positive integer");
  }
  if (!isStage(stage)) {
    throw invalidJob("stage is not a Nibfin stage");
  }
  if (reason !== undefined && !isCode(reason)) {
    throw invalidJob("reason is not a short code");
  }
  if (
    assignee !== undefined &&
    assignee !== null &&
    !(typeof assignee === "number" && Number.isSafeInteger(assignee) && assignee > 0)
  ) {
    throw invalidJob("assignee is not a user id or null");
  }
  const wake: Wake = {
    repo,
    subject: verify ? { verify } : { issue: issue as number },
    stage,
    writers: [],
    unconditional: true,
  };
  if (reason !== undefined) {
    wake.reason = reason;
  }
  if (assignee !== undefined) {
    wake.assignee = assignee;
  }
  if (verifyStage !== undefined) {
    wake.verifyStage = verifyStage;
  }
  const title = verify ? undefined : usableTitle(body.title);
  if (title !== undefined) {
    wake.title = title;
  }
  return wake;
}
