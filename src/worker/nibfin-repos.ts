// The repositories the signed-in user uses Nibfin in, for the MCP views (Proposal
// R5.46, R5.50, R9.16): those the user registered, and every one registered in an
// installation the user is the admin of (R14.17). Only the objects of installations the
// user reaches are asked (R2.13), GitHub is read with the user's token, and nothing is
// stored (R2.12).
import {
  accessibleRepos,
  membershipOf,
  type UserInstallation,
} from "./github-user.ts";
import type { GitHubDeps } from "./github.ts";
import { WorkerError } from "./http.ts";
import { isAdmin } from "./identify.ts";
import { queueOf } from "./installation-object.ts";
import { ObjectQuota } from "./mcp-ask.ts";
import type { ToolContext } from "./mcp-tools.ts";
import { maxAskedInstallations, registrationsIn } from "./my-installations.ts";
import { OutOfRoom, subrequestLimit } from "./subrequests.ts";

export interface NibfinRepo {
  repo: string;
  url: string;
  visibility: string;
  permission: string | null;
}

/**
 * The installations among `asked` that hold registrations for the user, with those
 * repositories. `deps` counts its requests in `context.count`, where each call to an
 * installation's object is counted too.
 */
export async function registeredIn(
  context: ToolContext,
  deps: GitHubDeps,
  token: string,
  asked: readonly UserInstallation[],
) {
  const { env, origin, count, userId } = context;
  const admin = new Set<number>();
  for (const { id, account, accountId } of asked) {
    const { login, type } = account;
    const known = { login, type, id: accountId ?? NaN };
    if (await isAdmin(known, userId, () => membershipOf(deps, token, login))) {
      admin.add(id);
    }
  }
  const found = await registrationsIn(origin, userId, asked, (id, mine) => {
    if (count.used >= subrequestLimit) {
      throw new OutOfRoom();
    }
    count.used += 1;
    return queueOf(env, id).fetch(mine);
  }, admin);
  if (found instanceof Response) {
    throw new ObjectQuota(found);
  }
  return found;
}

/** One read's reason for not answering a part of the list, which is then not shown. */
const limited = (message: string) =>
  new WorkerError(503, "SUBREQUESTS_LIMITED", message);

/**
 * The registered repositories among the installations the user reaches, with what
 * GitHub says of each, in the order of their names. One that GitHub does not list for
 * the user is left out: the user has no explicit access to it (R2.13), or it was
 * renamed since its registration. A list that cannot be read whole is refused.
 */
export async function nibfinRepos(
  context: ToolContext,
  deps: GitHubDeps,
  token: string,
  reached: readonly UserInstallation[],
): Promise<NibfinRepo[]> {
  if (reached.length > maxAskedInstallations) {
    throw limited("The user reaches too many installations to read them all");
  }
  const asked = [...reached].sort((a, b) => a.id - b.id);
  const registered = await registeredIn(context, deps, token, asked);
  const found = new Map<string, NibfinRepo>();
  for (const { id, repos } of registered) {
    if (repos.length === 0) {
      continue;
    }
    const listed = await accessibleRepos(deps, token, id, repos);
    if (!listed.complete) {
      throw limited("GitHub lists more repositories than one request reads");
    }
    for (const repo of listed.found.values()) {
      const { fullName, url, visibility, permission } = repo;
      found.set(fullName.toLowerCase(),
        { repo: fullName, url, visibility, permission });
    }
  }
  return [...found]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([, repo]) => repo);
}
