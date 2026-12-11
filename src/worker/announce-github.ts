// The GitHub calls that announce a Proposal version (Proposal R14.11): a token narrowed
// to a project's repositories and the `repository_dispatch` event sent to each. They
// retry and report errors like every other call of the Worker (`github.ts`).
import { appJwt } from "./app-jwt.ts";
import type { Config } from "./config.ts";
import { installedRepos, mint } from "./github-app.ts";
import { call, type GitHubDeps, unavailable } from "./github.ts";

/**
 * A token of the installation that may only write the contents of the repositories
 * with the ids `repoIds`, which `repository_dispatch` needs, and what GitHub calls
 * them now, so that a renamed one is addressed by its current name. At most
 * `perPage` ids are asked for, so the list is one page.
 */
export async function projectToken(
  deps: GitHubDeps,
  config: Config,
  installation: number,
  repoIds: number[],
): Promise<{ token: string; repos: { id: unknown; fullName: string }[] }> {
  const jwt = await appJwt(config, deps.now());
  const permissions = { contents: "write" } as const;
  const options = { repositoryIds: repoIds, permissions };
  const { token } = await mint(deps, jwt, installation, options);
  const { repos } = await installedRepos(deps, token);
  return { token, repos };
}

/** Sends one `repository_dispatch` event to the repository `fullName`. */
export async function repositoryDispatch(
  deps: GitHubDeps,
  token: string,
  fullName: string,
  eventType: string,
  payload: object,
): Promise<void> {
  const [owner, name] = fullName.split("/");
  const path = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}` +
    "/dispatches";
  const body = { event_type: eventType, client_payload: payload };
  try {
    await call(deps, { method: "POST", path, auth: token, body });
  } catch (error) {
    throw unavailable("Sending the event", error, "installation");
  }
}
