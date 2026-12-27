// How nibfin-host starts a job container. Setting up the container's user namespace
// can fail for a moment, so such a start is tried again inside the running job
// (Proposal R4.42), and a container a failed start left is never taken for a finished
// job.
import { maxRetries, type Wait } from "../github/retry.ts";
import { describeFailure } from "../stages/pending.ts";
import type { JobLog } from "./job-log.ts";
import type { ContainerState, Podman } from "./podman.ts";
import { PodmanExit } from "./pull-image.ts";

/** The files of a user namespace's setup, as an OCI runtime's error names them. */
const userNamespaceFile = /\b(ping_group_range|uid_map|gid_map)\b/;

/**
 * The state of the container `name` if it has started, or `undefined` when there is
 * none. A container that never started is removed, so that its name is free.
 */
export async function findStarted(
  podman: Podman,
  name: string,
  log: JobLog,
): Promise<ContainerState | undefined> {
  const found = await podman.state(name);
  if (!found?.unstarted) {
    return found;
  }
  log.line(`Removing the container ${name}, which never started`);
  try {
    await podman.removeUnstarted(name);
  } catch (error) {
    // Podman refuses when the container has started since it was looked at.
    const now = await podman.state(name);
    if (now?.unstarted) {
      throw error;
    }
    return now;
  }
  return undefined;
}

interface StartOptions {
  /** The `podman run` arguments after `--detach`. */
  args: readonly string[];
  /** The values `--env NAME` reads. */
  env: Record<string, string>;
  /** Waits before a retry; throws when the job was stopped meanwhile. */
  wait: Wait;
  log: JobLog;
}

/**
 * Starts the job container `name`. A start whose error names a file of the user
 * namespace's setup is tried again up to `maxRetries` times, after k² seconds before
 * retry `k`; any other error, and the last try's, is thrown as it is. Returns without
 * another try when the container turns out to have started.
 */
export async function startContainer(
  podman: Podman,
  name: string,
  options: StartOptions,
  k = 1,
): Promise<void> {
  const { args, env, wait, log } = options;
  try {
    await podman.start(args, env, log.sink);
    return;
  } catch (error) {
    const { cause } = error as Error;
    if (!(cause instanceof PodmanExit && userNamespaceFile.test(cause.stderr))) {
      throw error;
    }
    if (k > maxRetries) {
      log.line(`podman run: ${cause.message}; no retry is left`);
      throw error;
    }
    let found;
    try {
      found = await findStarted(podman, name, log);
    } catch (unknown) {
      // A container may have started: another one could run the job twice.
      log.line(`Not starting ${name} again: ${describeFailure(unknown)}`);
      throw error;
    }
    if (found !== undefined) {
      log.line(`The container ${name} did start despite: ${cause.message}`);
      return;
    }
    const seconds = k * k;
    const retry = `retry ${k} of ${maxRetries}`;
    log.line(`podman run (${retry}): ${cause.message}; waiting ${seconds} s`);
    await wait(seconds);
  }
  // The wait comes right before the next try, so a stopped job starts nothing.
  await startContainer(podman, name, options, k + 1);
}
