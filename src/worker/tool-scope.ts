// The repositories the `repo` or `project` argument of an MCP tool puts in scope: those
// the user has explicit access to where the Nibfin App is installed (Proposal R14.1),
// read with the user's token. Every GitHub call and the call to the installation's
// object are counted against the request's subrequests.
import { hasRoom, type ScopeRepo } from "./delivered-read.ts";
import { accessibleRepos, type UserInstallation } from "./github-user.ts";
import { WorkerError } from "./http.ts";
import { askInstallation } from "./installation-object.ts";
import { chosenInstallation, type ToolContext } from "./mcp-tools.ts";
import type { Project } from "./proposal/index.ts";
import { repository } from "./repo-name.ts";
import { notFound } from "./repo-reads.ts";
import { counted } from "./subrequests.ts";
import type { OpError } from "./view-errors.ts";

export const listingCapped: OpError = {
  code: "LISTING_CAPPED",
  message: "Not every installation or repository was listed, as the page cap cut it",
};

export const noRoom = () => new WorkerError(
  503, "TRY_AGAIN", "This request has no GitHub call left; call again");

/** `context` whose GitHub calls are counted, once one more of them fits. */
export function scoped(context: ToolContext): ToolContext {
  if (!hasRoom(context.count)) {
    throw noRoom();
  }
  return { ...context, deps: counted(context.deps, context.count) };
}

/**
 * The repository `repoArg` names, in the installation of its owner. `repo` is missing
 * when the listing was cut (`capped`) before it showed up.
 */
export async function repoInScope(
  context: ToolContext,
  token: string,
  repoArg: string,
  org?: string,
): Promise<{
  installation: UserInstallation;
  /** The listed name, or the asked one while the repository was not listed. */
  name: string;
  repo?: ScopeRepo;
  capped: boolean;
}> {
  const asked = repository(repoArg);
  const [owner] = asked.split("/");
  if (org !== undefined && org.toLowerCase() !== owner.toLowerCase()) {
    const message = "`org` is not the owner of `repo`";
    throw new WorkerError(400, "INVALID_ARGUMENT", message);
  }
  const installation = await chosenInstallation(scoped(context), token, owner);
  const { found, complete } = await accessibleRepos(
    scoped(context).deps, token, installation.id, [asked]);
  const repo = found.get(asked);
  if (repo === undefined && complete) {
    throw notFound();
  }
  return {
    installation,
    name: repo?.fullName ?? asked,
    repo,
    capped: repo === undefined,
  };
}

/**
 * The refusal of a project id not found on `installation`'s account. It names that
 * account, so a forgotten `org` does not read as a project that does not exist.
 */
export function projectUnknown({ account }: UserInstallation): WorkerError {
  const message = `There is no project with this id on the account ${account.login}, ` +
    "or you can read none of its repositories. A project of another account needs " +
    "that account as `org`; `projects` with that `org` lists the ids.";
  return new WorkerError(404, "PROJECT_UNKNOWN", message);
}

/**
 * The refusal of a repository missing from the user's list of the installation. The
 * list does not tell a repository without the App from one the user cannot see or one
 * that does not exist, so the message claims none of these.
 */
export function repoUnlisted(
  { account }: UserInstallation,
  repo: string,
): WorkerError {
  const message = `${repo} is not among the repositories you can access through the ` +
    `Nibfin App on the account ${account.login}. The App must be installed on the ` +
    "repository on that account, and you must have access to it.";
  return new WorkerError(403, "REPO_ADMIN_REQUIRED", message);
}

/**
 * The repositories of the project `projectId` that the user can see, the project looked
 * up in `org`'s installation or the user's own.
 */
export async function projectInScope(
  context: ToolContext,
  token: string,
  projectId: string,
  org?: string,
): Promise<{
  installation: UserInstallation;
  project: Project;
  repos: ScopeRepo[];
  capped: boolean;
}> {
  const { env, origin, count } = context;
  const installation = await chosenInstallation(scoped(context), token, org);
  // The call to the installation's object is one subrequest too.
  scoped(context);
  count.used += 1;
  const answer =
    await askInstallation(env, origin, installation.id, token, "/projects");
  const project = (answer as { projects: Project[] }).projects
    .find(({ id }) => id === projectId);
  if (project === undefined) {
    throw projectUnknown(installation);
  }
  // Matched by id, so a repository renamed since it joined the project still counts.
  const { found, complete } = await accessibleRepos(
    scoped(context).deps, token, installation.id, project.repos.map(({ id }) => id));
  return { installation, project, repos: [...found.values()], capped: !complete };
}
