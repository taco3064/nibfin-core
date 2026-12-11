// Tells every repository of a project that its Proposal has a new version, by a
// `repository_dispatch` event (Proposal R14.11). The version is committed before any
// of this runs, so a failure is only logged and nothing here undoes or resends it.
import type { DurableObjectStorage } from "cloudflare:workers";
import type { Config } from "../config.ts";
import type { GitHubDeps } from "../github.ts";
import { projectToken, repositoryDispatch } from "../announce-github.ts";
import { log, WorkerError } from "../http.ts";
import type { Subrequests } from "../subrequests.ts";
import { byteLength } from "./model.ts";
import { type Project, readProject, type Version } from "./store.ts";

export const eventType = "nibfin-proposal-updated";

/** The largest `client_payload` sent; GitHub takes less than 64 KB. */
export const maxPayloadBytes = 48 * 1024;

/**
 * No attempt of the announcement starts once the invocation has made more requests
 * than this, which leaves room within the 50 of the Workers Free plan for the
 * redirects of the last one.
 */
export const announceCap = 46;

/** `deps` that counts every request on `requests`. */
export function counted(deps: GitHubDeps, requests: Subrequests): GitHubDeps {
  return {
    ...deps,
    fetch: (input, init) => {
      requests.used += 1;
      return deps.fetch(input, init);
    },
  };
}

/**
 * The event's `client_payload`. Id lists too long for it are cut from their ends, the
 * deleted ids first and the added ones last, and `truncated` says so.
 */
export function announcement(project: Project, version: Version) {
  const payload = {
    project: { id: project.id, name: project.name },
    version: version.n,
    previous: version.n - 1,
    added: [...version.added],
    changed: [...version.changed],
    deleted: [...version.deleted],
    text: version.text,
    truncated: false,
  };
  let excess = byteLength(JSON.stringify(payload)) - maxPayloadBytes;
  for (const ids of [payload.deleted, payload.changed, payload.added]) {
    while (excess > 0 && ids.length > 0) {
      // An id takes its JSON text and, unless it is the only one, a comma.
      const comma = ids.length > 1 ? 1 : 0;
      excess -= byteLength(JSON.stringify(ids.pop())) + comma;
      payload.truncated = true;
    }
  }
  return payload;
}

/** `deps` should count on `requests`; the cap is applied here. */
export interface AnnounceTarget {
  storage: DurableObjectStorage;
  deps: GitHubDeps;
  config: Config;
  installation: number;
  requests: Subrequests;
}

/**
 * Runs `work` with GitHub calls that stop at `announceCap`. A failure comes back as
 * its reason: `budget` when the cap stopped it, otherwise GitHub's last status, 0 for
 * no answer, or the error's code when GitHub was not asked.
 */
async function capped<T>(
  { deps, requests }: AnnounceTarget,
  work: (deps: GitHubDeps) => Promise<T>,
): Promise<{ value: T } | { reason: string | number }> {
  let stopped = false;
  let status: number | undefined;
  const spent = () => requests.used > announceCap;
  const bounded: GitHubDeps = {
    ...deps,
    fetch: async (input, init) => {
      if (spent()) {
        stopped = true;
        throw new Error("The request budget is spent");
      }
      status = 0;
      const response = await deps.fetch(input, init);
      status = response.status;
      return response;
    },
    // No retry can follow once the budget is spent, so nothing is waited for.
    wait: (seconds) => spent() ? Promise.resolve() : deps.wait(seconds),
  };
  try {
    return { value: await work(bounded) };
  } catch (error) {
    const code = error instanceof WorkerError ? error.code : "WORKER_FAILED";
    return { reason: stopped ? "budget" : (status ?? code) };
  }
}

/**
 * A token for the project's repositories. GitHub may refuse the whole token for one
 * repository that has left the installation, so after a failure the project is read
 * again, and if its removal has taken repositories out by now, one more token is
 * asked for the rest.
 */
async function tokenFor(target: AnnounceTarget, project: Project) {
  const { storage, config, installation } = target;
  const mint = async (ids: number[]) => {
    const minted = await capped(target, (deps) =>
      projectToken(deps, config, installation, ids));
    return "value" in minted ? { ...minted.value, ids } : minted;
  };
  const asked = project.repos.map(({ id }) => id);
  const first = await mint(asked);
  if ("ids" in first) {
    return first;
  }
  const now = (await readProject(storage, project.id))?.repos ?? [];
  // A repository attached since the version was written gets no event for it.
  const left = asked.filter((id) => now.some((repo) => repo.id === id));
  const shrunk = left.length > 0 && left.length < asked.length;
  return shrunk ? mint(left) : first;
}

/**
 * Sends the event of `version` to each repository `project` had when the version was
 * written, one after another. Never rejects.
 */
export async function announce(
  target: AnnounceTarget,
  project: Project,
  version: Version,
): Promise<void> {
  const about = {
    installation: target.installation,
    project: project.id,
    version: version.n,
  };
  const failed = (repo: number | "all", reason: string | number) =>
    log("PROPOSAL_ANNOUNCE_FAILED", { ...about, repo, reason });
  try {
    const minted = await tokenFor(target, project);
    if (!("ids" in minted)) {
      failed("all", minted.reason);
      return;
    }
    const payload = announcement(project, version);
    let sent = 0;
    for (const id of minted.ids) {
      const repo = minted.repos.find((item) => item.id === id);
      if (repo === undefined) {
        failed(id, "not_listed");
        continue;
      }
      const result = await capped(target, (deps) =>
        repositoryDispatch(deps, minted.token, repo.fullName, eventType, payload));
      if ("value" in result) {
        sent += 1;
      } else {
        failed(id, result.reason);
      }
    }
    log("PROPOSAL_ANNOUNCED", { ...about, sent });
  } catch (error) {
    // Only reading the project again can end up here.
    failed("all", (error as Error).name);
  }
}
