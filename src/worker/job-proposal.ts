// What `GET /jobs/{id}/proposal` answers: the current Proposal of the project the job's
// repository belongs to, or `null`, for the host the job runs on, whoever owns it
// (R2.13, R14.10). A light-stage job runs no agent and gets none, so a host registered
// with a code without a list never receives one. A limited station gets it only for a
// repository it serves. Writes nothing.
import type { DurableObjectStorage } from "cloudflare:workers";
import type { Config } from "./config.ts";
import type { GitHubDeps } from "./github.ts";
import type { HostRecord } from "./hosts.ts";
import { notServed, ownJob, servedId } from "./job-token.ts";
import { projectPrefix } from "./keys.ts";
import { jobProposal } from "./proposal/index.ts";
import { isLight } from "./queue.ts";
import { repoIdOf } from "./repo-id.ts";

export async function proposalOfJob(
  { storage, config, deps, installation }: {
    storage: DurableObjectStorage;
    config: Config;
    deps: GitHubDeps;
    installation: number;
  },
  host: HostRecord,
  id: string,
) {
  const job = await ownJob(storage, host, id);
  const limited = host.repos !== undefined && !isLight(job.stage);
  if (limited) {
    await servedId(storage, host, job.repo);
  }
  // Without any project there is nothing to ask GitHub for.
  if (isLight(job.stage) ||
    (await storage.list({ prefix: projectPrefix, limit: 1 })).size === 0) {
    return { proposal: null };
  }
  const repoId = await repoIdOf(deps, config, installation, job.repo);
  if (limited && !host.repos!.some((named) => named.id === repoId)) {
    throw notServed(job.repo);
  }
  const proposal = (await jobProposal(storage, repoId)) ?? null;
  // Another event may have taken the job back, or the repository may have left the
  // registrations, while GitHub was answering.
  await ownJob(storage, host, id);
  if (limited) {
    await servedId(storage, host, job.repo);
  }
  return { proposal };
}
