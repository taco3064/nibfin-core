// Which route started Core, read from its own process environment before any agent
// runs. The GitHub Actions route sets `NIBFIN_RUN_REPO` (and `NIBFIN_RUN_ID`); the
// Worker route is a job container nibfin-host started, which sets `NIBFIN_JOB`, the
// App bot's login and the job socket (src/host/README.md). Nothing else in a stage
// depends on the route.
import { isAbsolute } from "node:path";
import type { Repo } from "../github/index.ts";
import { type HostJob, InvalidJob, jobReference, parseJob } from "../host/job.ts";
import { StageError } from "./errors.ts";
import { runUrl } from "./pending.ts";

/** A job container nibfin-host started: its checked job, App bot login and socket. */
export interface WorkerRoute {
  kind: "worker";
  job: HostJob;
  /** The Nibfin App bot's login, `<slug>[bot]`. */
  bot: string;
  /** The job socket's absolute path in the container. */
  socket: string;
}

export type JobRoute = { kind: "actions" } | WorkerRoute;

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
 * The route from the environment: the Actions route without `NIBFIN_JOB`, else the
 * Worker route with the job checked by the host's own `parseJob`, the bot login and
 * the socket path. `NIBFIN_JOB` together with an Actions variable, or a missing or
 * malformed Worker variable, is `STAGE_INPUT_INVALID` naming the variable, never its
 * value.
 */
export function readJobRoute(env: NodeJS.ProcessEnv): JobRoute {
  if (env.NIBFIN_JOB === undefined) {
    return { kind: "actions" };
  }
  for (const name of ["NIBFIN_RUN_REPO", "NIBFIN_RUN_ID"]) {
    if (env[name] !== undefined) {
      throw invalid("NIBFIN_JOB", `cannot be set together with ${name}`);
    }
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

/** What a command was asked to run, compared with the job under the Worker route. */
export interface CommandSubject {
  repo: Repo;
  stage: string;
  issue?: number;
  sha?: string;
}

/**
 * Under the Worker route, the command's `--repo` (without case), `--issue` or `--sha`
 * and stage must be the job's; a difference is `STAGE_INPUT_INVALID` naming the
 * option. The Actions route has nothing to compare.
 */
export function checkJobSubject(route: JobRoute, subject: CommandSubject): void {
  if (route.kind !== "worker") {
    return;
  }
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

/** The run a comment names: the Actions run URL, or `job <id>` under the Worker route. */
export function runReference(context: {
  route?: JobRoute;
  runRepo?: Repo;
  runId?: number;
}): string | undefined {
  if (context.route?.kind === "worker") {
    return jobReference(context.route.job.id);
  }
  return runUrl(context.runRepo, context.runId);
}

/**
 * The commit a Worker-route job was woken for, from its reason `commit:<sha>`: the
 * signal that GitHub has seen that commit's push, so its push runs are known.
 */
export function seenCommitOf(route: JobRoute): string | undefined {
  if (route.kind !== "worker") {
    return undefined;
  }
  const match = /^commit:([0-9a-f]{40})$/.exec(route.job.reason ?? "");
  return match === null ? undefined : match[1];
}

/** The `commit:<sha>` reason that carries the push signal of `sha`. */
export function commitReason(sha: string): string {
  return `commit:${sha}`;
}

/**
 * Reads the route of `nibfin run` from `env` and, under the Worker route, checks the
 * command's `stage` and `context` against the job and sets `context.route`. Returns
 * `context`.
 */
export function attachJobRoute<
  T extends { repo: Repo; issue: number; route?: JobRoute },
>(
  context: T,
  env: NodeJS.ProcessEnv,
  stage: string,
): T {
  const route = readJobRoute(env);
  checkJobSubject(route, { repo: context.repo, issue: context.issue, stage });
  if (route.kind === "worker") {
    context.route = route;
  }
  return context;
}
