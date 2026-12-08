// Who asks the Nibfin Worker with a gh token, and whether that user may. The token is
// used for this request only and is neither stored nor logged.
import type { Config } from "./config.ts";
import { type GitHubDeps, isActiveAdmin, isActiveMember, userOf } from "./github.ts";
import { bearer, WorkerError } from "./http.ts";

/**
 * The GitHub user of the request's gh token, who must be this Worker's owner (a user
 * Worker) or an active member (an organization Worker, R5.86). With `admin`, an
 * organization Worker takes only an active admin of the organization (R5.88).
 */
export async function identify(
  config: Config,
  deps: GitHubDeps,
  request: Request,
  admin: boolean,
): Promise<{ id: number; login: string }> {
  const token = bearer(request);
  if (token === undefined) {
    throw new WorkerError(401, "GH_TOKEN_MISSING", "A gh token is required");
  }
  const user = await userOf(deps, token);
  if (!config.organization && user.id !== config.ownerId) {
    throw new WorkerError(403, "NOT_OWNER", `${user.login} does not own this Worker`);
  }
  if (
    config.organization &&
    admin &&
    !(await isActiveAdmin(deps, token, config.owner))
  ) {
    throw new WorkerError(
      403,
      "NOT_ADMIN",
      `${user.login} is not an active admin of ${config.owner}`,
    );
  }
  if (
    config.organization &&
    !admin &&
    !(await isActiveMember(deps, token, config.owner))
  ) {
    throw new WorkerError(
      403,
      "NOT_MEMBER",
      `${user.login} is not an active member of ${config.owner}`,
    );
  }
  return user;
}
