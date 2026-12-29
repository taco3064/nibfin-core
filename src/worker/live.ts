// The slot summary `/live` shows of one installation, the Owner's, to anyone (R9.57):
// only the hosts of the installation's account user and only that user's jobs, without
// any host, slot, job or user id or name.
import type { DurableObjectStorage } from "cloudflare:workers";
import type { Config } from "./config.ts";
import { type Account, installationAccount } from "./github-app.ts";
import type { GitHubDeps } from "./github.ts";
import { listHosts } from "./hosts.ts";
import { log, WorkerError } from "./http.ts";
import {
  type HostView,
  isStarted,
  type Job,
  ownersJob,
  stagesOnly,
  subjectFields,
} from "./queue.ts";
import { registrantsOf } from "./registry.ts";
import { slotCounts } from "./slot-counts.ts";
import { shownState } from "./station-waits.ts";

/** For how long a failed read of the account is not repeated. */
const retryAfterMs = 60 * 1000;

/**
 * The account of the object's installation, read from GitHub when first asked for and
 * kept in memory only, as the Worker stores no record of an account (R2.12). Anyone
 * may ask for `/live`, so requests share one read, and after a failed one no request
 * reads again for a minute.
 */
export class OwnerAccount {
  private pending: Promise<Account | undefined> | undefined;
  private failedAt: number | undefined;

  /** Undefined when the account could not be read. */
  read(
    deps: GitHubDeps,
    config: Config,
    installation: number,
  ): Promise<Account | undefined> {
    const failed = this.failedAt;
    if (failed !== undefined && deps.now() - failed < retryAfterMs) {
      return Promise.resolve(undefined);
    }
    this.pending ??= installationAccount(deps, config, installation).catch((error) => {
      this.pending = undefined;
      this.failedAt = deps.now();
      const code = error instanceof WorkerError ? error.code : "WORKER_FAILED";
      log("LIVE_ACCOUNT_UNREADABLE", { error: code });
      return undefined;
    });
    return this.pending;
  }
}

/**
 * The summary of the hosts of the user `owner` and of the jobs that are theirs (see
 * `ownersJob`); a running one counts only on one of those hosts, and one that waits on
 * its station for a place counts as queued. A busy slot is listed with its repository,
 * Issue, title when one is known and stage.
 */
export async function liveSummary(
  storage: DurableObjectStorage,
  jobs: readonly Job[],
  connected: readonly HostView[],
  owner: number,
) {
  const registered = await listHosts(storage, owner);
  const own = new Set(registered.map((host) => host.id));
  const current = shownState(jobs, connected);
  const online = current.hosts.filter((host) => host.userId === owner);
  const registrants = await registrantsOf(storage, jobs.map((job) => job.repo));
  const shown = current.jobs.filter((job) =>
    ownersJob(job, owner, registrants) && (!isStarted(job) || own.has(job.host!)));
  const working = new Set(
    online.filter((host) => !stagesOnly(host)).map((host) => host.id),
  );
  const busy = shown
    .filter((job) => isStarted(job) && working.has(job.host!))
    .sort((a, b) => a.seq - b.seq)
    .flatMap(({ provider, repo, subject, title, stage }) => {
      const { issue } = subjectFields(subject);
      return provider === undefined || issue === undefined
        ? []
        : [{ provider, repo, issue, title, stage }];
    });
  return {
    hosts: { online: online.length, total: registered.length },
    ...slotCounts(shown, online),
    jobs: busy,
  };
}
