// Who may read and change a project (Proposal R14.6), asked of GitHub with the user's
// own token for this request only; the token is never stored, logged or forwarded.
// Only explicit access counts: GitHub lists for a user the installation's repositories
// they were given access to, not every public one they could look at.
import { accessibleRepos, type ReachedRepo } from "../github-user.ts";
import type { GitHubDeps } from "../github.ts";
import { WorkerError } from "../http.ts";
import { asUserToken, reachingUser } from "../identify.ts";
import type { Project } from "./store.ts";

export interface Caller {
  user: { id: number; login: string };
  /**
   * Which of `asked` (names or ids) the installation covers and the user has explicit
   * access to; `complete` is false when GitHub's list was not read to its end.
   */
  reach: (asked: ReadonlyArray<string | number>) => Promise<Reach>;
}

export interface Reach {
  found: Map<string | number, ReachedRepo>;
  complete: boolean;
}

/** The user of `token`, who must reach `installation`. */
export async function caller(
  deps: GitHubDeps,
  installation: number,
  token: string | undefined,
): Promise<Caller> {
  const own = asUserToken(token);
  const user = await reachingUser(deps, own, installation);
  return {
    user,
    reach: (asked) => accessibleRepos(deps, own, installation, asked),
  };
}

/**
 * The refusal of a check that failed, or that GitHub's list was too long to make.
 * `details` go only with the former: a list not read to its end says nothing about them.
 */
function refused(
  { complete }: Reach,
  code: string,
  message: string,
  details?: Record<string, unknown>,
): WorkerError {
  return complete
    ? new WorkerError(403, code, message, details)
    : new WorkerError(
        403,
        "PROJECT_ACCESS_UNREADABLE",
        "Your repositories of this installation are too many to read in full",
      );
}

/** The project's repositories the user has explicit access to. */
const reached = (reach: Reach, project: Project) =>
  project.repos.flatMap(({ id }) => reach.found.get(id) ?? []);

export function mayRead(reach: Reach, project: Project): void {
  if (reached(reach, project).length === 0) {
    const message = "You have access to no repository of this project";
    throw refused(reach, "PROJECT_READ_DENIED", message);
  }
}

export function mayWrite(reach: Reach, project: Project): void {
  if (!reached(reach, project).some(({ writable }) => writable)) {
    const message = "You need write access to a repository of this project";
    throw refused(reach, "PROJECT_WRITE_DENIED", message);
  }
}

/**
 * The asked repository `repo`, of which the user must be an admin. One the user's list
 * does not hold is refused with `unlisted`, so the MCP tools can tell it from one listed
 * without admin rights. It may not exist, so the refusal does not claim that it does.
 */
export function adminOf(reach: Reach, repo: string): ReachedRepo {
  const found = reach.found.get(repo);
  if (found === undefined) {
    const message =
      `${repo} is not among the repositories you can access in this installation`;
    throw refused(reach, "REPO_ADMIN_REQUIRED", message, { unlisted: repo });
  }
  if (!found.admin) {
    const message = `You need admin access to ${repo}`;
    throw refused(reach, "REPO_ADMIN_REQUIRED", message);
  }
  return found;
}
