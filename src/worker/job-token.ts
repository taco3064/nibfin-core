// What `POST /jobs/{id}/token` and `done` need of a job: that it runs on the asking
// host, and the installation token it may get.
import type { DurableObjectStorage } from "cloudflare:workers";
import type { Config } from "./config.ts";
import { installationToken, stageToken } from "./github-app.ts";
import type { GitHubDeps } from "./github.ts";
import type { HostRecord } from "./hosts.ts";
import { WorkerError } from "./http.ts";
import { jobKey } from "./keys.ts";
import { isStarted, type Job } from "./queue.ts";
import { reposOf } from "./registry.ts";

/** The job `id` that runs on `host`; anything else is `403 JOB_NOT_YOURS`. */
export async function ownJob(
  storage: DurableObjectStorage,
  host: HostRecord,
  id: string,
): Promise<Job> {
  const job = await storage.get<Job>(jobKey(id));
  if (job === undefined || job.host !== host.id || !isStarted(job)) {
    throw new WorkerError(403, "JOB_NOT_YOURS", "No job of this host has that id");
  }
  return job;
}

/**
 * The job `host` may get a token for. A host registered with a code gets one only for
 * a verification stage running on it, and anything else is `403 HOST_NOT_ALLOWED`.
 */
export async function tokenJob(
  storage: DurableObjectStorage,
  host: HostRecord,
  id: string,
): Promise<Job> {
  if (host.code !== true) {
    return ownJob(storage, host, id);
  }
  const job = await storage.get<Job>(jobKey(id));
  if (job === undefined || job.host !== host.id || !isStarted(job) ||
    job.verifyStage === undefined) {
    const message = "A host registered with a code gets tokens for its stages only";
    throw new WorkerError(403, "HOST_NOT_ALLOWED", message);
  }
  return job;
}

/**
 * An installation token for `job` on `host`: as wide as R4.33 gives it, or, for a
 * host registered with a code, narrowed to what a verification stage does (see
 * `stageToken`).
 */
export async function jobToken(
  { storage, config, deps, installation }: {
    storage: DurableObjectStorage;
    config: Config;
    deps: GitHubDeps;
    installation: number;
  },
  host: HostRecord,
  job: Job,
) {
  if (host.code === true) {
    return stageToken(deps, config, installation, job.repo);
  }
  // The job runs on a host of its Assignee, or of the user who takes a job without
  // one, so these are that user's registrations and nobody else's (R4.33, R5.59).
  const registered = (await reposOf(storage, host.userId)).map(({ repo }) => repo);
  return installationToken(deps, config, installation, job.repo, registered);
}
