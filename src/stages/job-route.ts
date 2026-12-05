// The job Core was started for, read from its own process environment before any
// agent runs: nibfin-host starts every job container with `NIBFIN_JOB`, the App bot's
// login and the job socket (src/host/README.md).
import { isAbsolute } from "node:path";
import type { Repo } from "../github/index.ts";
import { type HostJob, InvalidJob, jobReference, parseJob } from "../host/job.ts";
import { StageError } from "./errors.ts";

/** A job container nibfin-host started: its checked job, App bot login and socket. */
export interface WorkerRoute {
  kind: "worker";
  job: HostJob;
  /** The Nibfin App bot's login, `<slug>[bot]`. */
  bot: string;
  /** The job socket's absolute path in the container. */
  socket: string;
}

/** The login of a GitHub App bot. */
export const botLoginPattern = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\[bot\]$/;

function invalid(field: string, reason: string): StageError {
  return new StageError("STAGE_INPUT_INVALID", `${field} ${reason}`);
}

function readJob(text: string): HostJob {
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new InvalidJob(undefined, "the job is not an object");
    }
    return parseJob(parsed as Record<string, unknown>);
  } catch (error) {
    // Only the reason is kept: the value is never repeated.
    const reason = error instanceof InvalidJob ? error.message : "it is not JSON";
    throw invalid("NIBFIN_JOB", `is not a valid job (${reason})`);
  }
}

/**
 * The job from the environment, checked by the host's own `parseJob`, with the bot
 * login and the socket path. A missing or malformed variable is `STAGE_INPUT_INVALID`
 * naming the variable, never its value.
 */
export function readJobRoute(env: NodeJS.ProcessEnv): WorkerRoute {
  if (env.NIBFIN_JOB === undefined) {
    throw invalid("NIBFIN_JOB", "is missing");
  }
  const job = readJob(env.NIBFIN_JOB);
  const bot = env.NIBFIN_GITHUB_BOT;
  if (bot === undefined || !botLoginPattern.test(bot)) {
    throw invalid("NIBFIN_GITHUB_BOT", "must be an App bot login <slug>[bot]");
  }
  const socket = env.NIBFIN_HOST_SOCKET;
  if (socket === undefined || !isAbsolute(socket)) {
    throw invalid("NIBFIN_HOST_SOCKET", "must be an absolute path");
  }
  return { kind: "worker", job, bot, socket };
}

/** What a command was asked to run, compared with the job. */
export interface CommandSubject {
  repo: Repo;
  stage: string;
  issue?: number;
  sha?: string;
}

/**
 * The command's `--repo` (without case), `--issue` or `--sha` and stage must be the
 * job's; a difference is `STAGE_INPUT_INVALID` naming the option.
 */
export function checkJobSubject(route: WorkerRoute, subject: CommandSubject): void {
  const { job } = route;
  const repo = `${subject.repo.owner}/${subject.repo.repo}`;
  if (repo.toLowerCase() !== job.repo.toLowerCase()) {
    throw invalid("--repo", "differs from NIBFIN_JOB");
  }
  if (subject.stage !== job.stage) {
    throw invalid("--stage", "differs from NIBFIN_JOB");
  }
  if (subject.issue !== job.issue) {
    throw invalid("--issue", "differs from NIBFIN_JOB");
  }
  if (subject.sha?.toLowerCase() !== job.sha) {
    throw invalid("--sha", "differs from NIBFIN_JOB");
  }
}

/** The run a comment names: `job <id>` (Proposal R4.59). */
export function runReference({ route }: { route: WorkerRoute }): string {
  return jobReference(route.job.id);
}

/**
 * The commit the job was woken for, from its reason `commit:<sha>`: the
 * signal that GitHub has seen that commit's push, so its push runs are known.
 */
export function seenCommitOf(route: WorkerRoute): string | undefined {
  const match = /^commit:([0-9a-f]{40})$/.exec(route.job.reason ?? "");
  return match === null ? undefined : match[1];
}

/** The `commit:<sha>` reason that carries the push signal of `sha`. */
export function commitReason(sha: string): string {
  return `commit:${sha}`;
}

/**
 * Reads the job of `nibfin run` from `env`, checks the command's `stage` and `context`
 * against it and sets `context.route`. Returns `context`.
 */
export function attachJobRoute<T extends { repo: Repo; issue: number }>(
  context: T,
  env: NodeJS.ProcessEnv,
  stage: string,
): T & { route: WorkerRoute } {
  const route = readJobRoute(env);
  checkJobSubject(route, { repo: context.repo, issue: context.issue, stage });
  return Object.assign(context, { route });
}
