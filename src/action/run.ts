// The Action's commands: each connects one command's inputs and the Job log to the
// Core module that holds its rules (#776).
import { readFileSync } from "node:fs";
import {
  type ActingClient,
  connectAs,
  connectClient,
  type LogLine,
} from "../github/client.ts";
import { readExhaustedLimit } from "../github/rate-limit.ts";
import { formatIssue } from "../github/repo.ts";
import { realWait, type Wait } from "../github/retry.ts";
import { dispatchRepository } from "../github/workflow-dispatch.ts";
import { runWake } from "../route/wake.ts";
import { type Age, createAge } from "../runner-request/age.ts";
import { answerRequest } from "../runner-request/answer.ts";
import { required } from "../stages/context.ts";
import {
  askPersonOnce,
  describeFailure,
  JobFailedError,
  RateLimitedJobError,
} from "../stages/pending.ts";
import { checkEndedRun } from "../stages/run-ended.ts";
import {
  type ActionCommand,
  inputName,
  readCommand,
  readJobFailedInputs,
  readPullImageInputs,
  readRepositoryDispatchInputs,
  readRunEndedInputs,
  readRunnerRequestInputs,
  readWakeInputs,
} from "./inputs.ts";
import {
  pullImage as pullWithRetries,
  realPodman,
  type RunPodman,
} from "./pull-image.ts";

/** The account a job's `GITHUB_TOKEN` writes as; gh-nibfin takes answers only from it. */
export const jobTokenLogin = "github-actions[bot]";

export interface OutputStream {
  write(text: string): unknown;
}

export interface ActionIo {
  stdout: OutputStream;
  stderr: OutputStream;
}

/** What the Action uses; tests replace them. */
export interface ActionDeps {
  env: NodeJS.ProcessEnv;
  connect: (token: string, log: LogLine) => Promise<ActingClient>;
  /** A client for a job's `GITHUB_TOKEN`, writing as `jobTokenLogin`. */
  connectJob: (token: string, log: LogLine) => Promise<ActingClient>;
  /** Reads the runner's event file. */
  readFile: (path: string) => string;
  /** `age`, run with only `PATH` from `env`. */
  age: (env: NodeJS.ProcessEnv) => Age;
  /** Runs podman; tests give a fake podman runner. */
  podman: RunPodman;
  /** The wait before a retry of `pull-image`. */
  wait: Wait;
}

export const defaultActionDeps: ActionDeps = {
  env: process.env,
  connect: (token, log) => connectClient(token, {}, log),
  connectJob: (token, log) => connectAs(token, jobTokenLogin, {}, log),
  readFile: (path) => readFileSync(path, "utf8"),
  age: (env) => createAge(env),
  podman: realPodman,
  wait: realWait,
};

type Command = (io: ActionIo, deps: ActionDeps) => Promise<number>;

const lineLog = (io: ActionIo) => (line: string) => void io.stdout.write(`${line}\n`);

/**
 * `job-failed`: the last step of a route, finish or stage Job that failed. It adds
 * `pending` unless Core already reported for the Issue (`askPersonOnce`): with
 * `GITHUB_RATE_LIMITED` when the Nibfin account's GitHub rate limit is exhausted
 * (`readExhaustedLimit`), so the repair stage runs the stage again by itself; with
 * `JOB_FAILED` otherwise. While the limit is exhausted, the client's later calls wait
 * for its reset inside this Job. A `repair` Job always gets `JOB_FAILED` without a
 * read: a cause naming the repair stage never starts the repair stage again (R4.50),
 * so `GITHUB_RATE_LIMITED` gains nothing there, and only `JOB_FAILED` carries the
 * amendment note under an `amend` record.
 */
async function jobFailed(io: ActionIo, deps: ActionDeps): Promise<number> {
  const inputs = readJobFailedInputs(deps.env);
  const log = lineLog(io);
  const client = await deps.connect(inputs.token, log);
  const { issue, stage, url } = inputs;
  const limit =
    stage === "repair" ? undefined : await readExhaustedLimit(client, log);
  const cause =
    limit === undefined
      ? new JobFailedError(stage)
      : new RateLimitedJobError(stage, limit);
  const wrote = await askPersonOnce(client, issue, cause, url, stage);
  const name = formatIssue(issue);
  io.stdout.write(
    wrote
      ? `Added pending to ${name}\n`
      : `${name}: Nibfin's stop stands; left as it is\n`,
  );
  return 0;
}

/**
 * `run-ended`: the final `ended` job of a shared-runner run whose Job did not
 * succeed. It runs `checkEndedRun` for this run, which reports the run when nothing
 * did and never dispatches one.
 */
async function runEnded(io: ActionIo, deps: ActionDeps): Promise<number> {
  const { token, ...input } = readRunEndedInputs(deps.env);
  const log = lineLog(io);
  const client = await deps.connect(token, log);
  await checkEndedRun(client, input, log);
  return 0;
}

/**
 * `wake`: the job of `nibfin-events.yml` and of the user `nibfin-issue.yml`. It runs
 * `runWake`; the `token` input is required only once an event wakes an Issue.
 */
async function wake(io: ActionIo, deps: ActionDeps): Promise<number> {
  const { token, ...input } = readWakeInputs(deps.env, deps.readFile);
  const log = lineLog(io);
  const connect = () => deps.connect(required(token, inputName("token")), log);
  await runWake(input, connect, log);
  return 0;
}

/**
 * `runner-request`: the step of `nibfin-runner-request.yml`. It answers the request
 * (`answerRequest`) with a client for `job-token` that writes as
 * `github-actions[bot]`; the `token` input is required only once the request passed
 * its body checks.
 */
async function runnerRequest(io: ActionIo, deps: ActionDeps): Promise<number> {
  const { token, jobToken, ...input } = readRunnerRequestInputs(deps.env, deps.readFile);
  const log = lineLog(io);
  const job = await deps.connectJob(jobToken, log);
  const connect = () => deps.connect(required(token, inputName("token")), log);
  await answerRequest(input, { job, connect, age: deps.age(deps.env), log });
  return 0;
}

/**
 * `repository-dispatch`: sends the `event-type` event with the JSON `payload` to
 * `repository` (`dispatchRepository`), as `nibfin-e2e-notify.yml` asks nibfin-e2e to
 * retest a delivered Issue. The log names the event and the repository, never the
 * payload.
 */
async function repositoryDispatch(io: ActionIo, deps: ActionDeps): Promise<number> {
  const inputs = readRepositoryDispatchInputs(deps.env);
  const client = await deps.connect(inputs.token, lineLog(io));
  const { repository, eventType, payload } = inputs;
  await dispatchRepository(client, repository, eventType, payload);
  io.stdout.write(`Sent ${eventType} to ${repository.owner}/${repository.repo}\n`);
  return 0;
}

/**
 * `pull-image`: pulls the Nibfin image the `image` input names with `podman pull`,
 * retrying a failed pull up to 3 times (`pullImage` in `pull-image.ts`), so the
 * `podman run` steps after it find the image present. It takes no token.
 */
async function pullImage(io: ActionIo, deps: ActionDeps): Promise<number> {
  const { image } = readPullImageInputs(deps.env);
  await pullWithRetries(image, {
    podman: deps.podman,
    wait: deps.wait,
    log: lineLog(io),
    env: deps.env,
    stdout: io.stdout,
    stderr: io.stderr,
  });
  io.stdout.write(`Pulled ${image}\n`);
  return 0;
}

const commands: Record<ActionCommand, Command> = {
  "job-failed": jobFailed,
  "pull-image": pullImage,
  "run-ended": runEnded,
  "repository-dispatch": repositoryDispatch,
  "runner-request": runnerRequest,
  wake,
};

/**
 * Runs the command the `command` input names and returns the exit code: 0 when it
 * did its work, 1 with the failure on stderr (its code and message, never an input's
 * value).
 */
export async function runAction(io: ActionIo, deps: ActionDeps): Promise<number> {
  try {
    return await commands[readCommand(deps.env)](io, deps);
  } catch (error) {
    io.stderr.write(`nibfin: ${describeFailure(error)}\n`);
    return 1;
  }
}
