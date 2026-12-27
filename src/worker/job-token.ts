// What a host's request needs of a job: that it runs on the asking host, that a station
// limited to repositories serves its repository, and the installation token it may get.
import type { DurableObjectStorage } from "cloudflare:workers";
import type { Config } from "./config.ts";
import { installationToken, namedToken, stageToken } from "./github-app.ts";
import type { GitHubDeps } from "./github.ts";
import type { HostRecord } from "./hosts.ts";
import { WorkerError } from "./http.ts";
import { jobKey } from "./keys.ts";
import { holdsRepo, servesRepo } from "./named-repos.ts";
import { isStarted, type Job } from "./queue.ts";
import { registrationOf, registrationsOf, reposOf } from "./registry.ts";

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

/** The refusal of a repository that a limited station does not serve. */
export function notServed(repo: string): WorkerError {
  const message = `This station does not serve ${repo}`;
  return new WorkerError(403, "REPO_NOT_SERVED", message);
}

/**
 * Refuses a wake of a repository that the list of the limited station `host` does not
 * hold, whether or not anyone registered it. Another host may wake any repository.
 */
export async function requireListed(
  storage: DurableObjectStorage,
  host: HostRecord,
  repo: string,
): Promise<void> {
  if (host.repos !== undefined) {
    const ids = (await registrationsOf(storage, repo)).map(({ repoId }) => repoId);
    if (!holdsRepo(host.repos, repo, ids)) {
      throw notServed(repo);
    }
  }
}

/**
 * The id under which the limited station `host` serves `repo` now, by the creator's own
 * registration of that name; otherwise `403 REPO_NOT_SERVED`.
 */
export async function servedId(
  storage: DurableObjectStorage,
  host: HostRecord,
  repo: string,
): Promise<number> {
  const registration = await registrationOf(storage, repo, host.userId);
  if (!servesRepo(host.repos!, registration)) {
    throw notServed(repo);
  }
  return registration!.repoId!;
}

/**
 * The job `host` may get a token for. A limited station gets one for a job running on
 * it whose repository it serves. Another host registered with a code gets one only for
 * a verification stage running on it, and anything else is `403 HOST_NOT_ALLOWED`.
 */
export async function tokenJob(
  storage: DurableObjectStorage,
  host: HostRecord,
  id: string,
): Promise<Job> {
  if (host.repos !== undefined) {
    const own = await ownJob(storage, host, id);
    await servedId(storage, host, own.repo);
    return own;
  }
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
 * verification stage of a host registered with a code, narrowed to what that does (see
 * `stageToken`). A limited station's token covers only repositories it serves.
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
  if (host.repos !== undefined) {
    const repoId = await servedId(storage, host, job.repo);
    if (job.verifyStage !== undefined) {
      return stageToken(deps, config, installation, job.repo, repoId);
    }
    const listed = new Set(host.repos.map((named) => named.id));
    const registered = (await reposOf(storage, host.userId)).flatMap(
      ({ repo, repoId: held }) =>
        held !== undefined && listed.has(held) ? [{ repo, repoId: held }] : []);
    return namedToken(deps, config, installation, job.repo, repoId, registered);
  }
  if (host.code === true) {
    return stageToken(deps, config, installation, job.repo);
  }
  // The job runs on a host of its Assignee, or of the user who takes a job without
  // one, so these are that user's registrations and nobody else's (R4.33, R5.59).
  const registered = (await reposOf(storage, host.userId)).map(({ repo }) => repo);
  return installationToken(deps, config, installation, job.repo, registered);
}
