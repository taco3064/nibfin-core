// nibfin-host's image pull: pulls the Nibfin image with `podman pull` and
// retries a failed pull, whatever the error (Proposal R4.53, the R4.37 model).
import {
  type ByteSink,
  describeExit,
  type ExitStatus,
  runStreaming,
} from "../agent/process.ts";
import { type LogLine, maxRetries, type Wait } from "../github/retry.ts";
import { StageError } from "../stages/errors.ts";

/** One podman run: its arguments, environment and where its output goes, unchanged. */
export interface PodmanRequest {
  args: readonly string[];
  env: NodeJS.ProcessEnv;
  stdout: ByteSink;
  stderr: ByteSink;
  /** Kills podman when it aborts. */
  signal?: AbortSignal;
}

/** Runs podman and reports its exit; rejects when it cannot be started. */
export type RunPodman = (request: PodmanRequest) => Promise<ExitStatus>;

export interface PullImageDeps {
  podman: RunPodman;
  /** The step's environment, which podman runs with. */
  env: NodeJS.ProcessEnv;
  wait: Wait;
  log: LogLine;
  /** The Job log's streams, which get every try's podman output unchanged. */
  stdout: ByteSink;
  stderr: ByteSink;
}

/** A `podman pull` that exited without success; its stderr is kept for the cause. */
export class PodmanExit extends Error {
  readonly status: ExitStatus;
  readonly stderr: string;

  constructor(status: ExitStatus, stderr: string) {
    const detail = lastLine(stderr);
    const exit = describeExit(status);
    super(detail === undefined ? exit : `${exit}: ${detail}`);
    this.name = "PodmanExit";
    this.status = status;
    this.stderr = stderr;
  }
}

function lastLine(text: string): string | undefined {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .findLast((line) => line !== "");
}

/** One try: `undefined` when the pull succeeded, otherwise the error. */
async function tryPull(image: string, deps: PullImageDeps): Promise<Error | undefined> {
  const chunks: string[] = [];
  const stderr: ByteSink = {
    write: (chunk) => {
      chunks.push(Buffer.from(chunk).toString("utf8"));
      return deps.stderr.write(chunk);
    },
  };
  try {
    const { env, stdout } = deps;
    const status = await deps.podman({ args: ["pull", image], env, stdout, stderr });
    return status.exitCode === 0 ? undefined : new PodmanExit(status, chunks.join(""));
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  }
}

/**
 * Pulls `image` with `podman pull <image>` and retries any failure (a non-zero exit, a
 * signal, or podman not starting) up to `maxRetries` times. Before retry `k` it logs
 * `podman pull <image> (retry k of 3): <cause>; waiting k² s` and waits k² seconds.
 * After the last failed try it throws `STAGE_IMAGE_PULL_FAILED` with the number of
 * tries and the last cause, keeping the last error as `cause`. It only ever pulls: no
 * container is started, so none is run twice.
 */
export async function pullImage(image: string, deps: PullImageDeps): Promise<void> {
  const what = `podman pull ${image}`;
  let error = await tryPull(image, deps);
  for (let k = 1; error !== undefined && k <= maxRetries; k += 1) {
    const seconds = k * k;
    const retry = `retry ${k} of ${maxRetries}`;
    deps.log(`${what} (${retry}): ${error.message}; waiting ${seconds} s`);
    await deps.wait(seconds);
    error = await tryPull(image, deps);
  }
  if (error !== undefined) {
    const tries = maxRetries + 1;
    throw new StageError(
      "STAGE_IMAGE_PULL_FAILED",
      `${what} failed after ${tries} tries (${maxRetries} retries): ${error.message}`,
      error,
    );
  }
}

/**
 * Runs `podman` from `PATH` in the current directory with empty stdin, forwarding
 * its stdout and stderr unchanged.
 */
export const realPodman: RunPodman = ({ args, env, stdout, stderr, signal }) =>
  runStreaming({
    command: { command: "podman", args: [] },
    args,
    cwd: process.cwd(),
    env,
    stdin: "",
    stdout,
    stderr,
    onLine: () => undefined,
    signal,
  });
