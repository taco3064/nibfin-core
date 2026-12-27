// Reads the repositories a request for a registration code names, and looks up their ids.
import type { Config } from "./config.ts";
import { appJwt } from "./app-jwt.ts";
import { installedRepos, mint } from "./github-app.ts";
import type { GitHubDeps } from "./github.ts";
import { WorkerError } from "./http.ts";
import type { NamedRepo } from "./named-repos.ts";
import { repoName } from "./registry.ts";

/**
 * The repositories a request for a code names, each once though matched without case,
 * or undefined when it names none. Anything but a non-empty array of `owner/name` texts
 * is `400 REPO_INVALID`: an empty list must never become a code without one.
 */
export function requestedRepos(value: unknown): string[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  const invalid = () =>
    new WorkerError(400, "REPO_INVALID", "repos is not a list of owner/name");
  if (!Array.isArray(value) || value.length === 0) {
    throw invalid();
  }
  const found = new Map<string, string>();
  for (const item of value) {
    const parts = typeof item === "string" ? item.split("/") : [];
    if (parts.length !== 2) {
      throw invalid();
    }
    const name = repoName(parts[0], parts[1]);
    found.set(name.toLowerCase(), name);
  }
  return [...found.values()];
}

/**
 * The repositories `names` with their ids, from one listing of the installation's
 * repositories with a token that may only read metadata and never leaves this function.
 * A name the listing does not show, such as an old name, is
 * `409 REPO_NOT_IN_INSTALLATION`.
 */
export async function installedIds(
  deps: GitHubDeps,
  config: Config,
  installation: number,
  names: readonly string[],
): Promise<NamedRepo[]> {
  const jwt = await appJwt(config, deps.now());
  const permissions = { metadata: "read" } as const;
  const { token } = await mint(deps, jwt, installation, { permissions });
  const { repos } = await installedRepos(deps, token);
  const listed = new Map(repos.map((repo) => [repo.fullName.toLowerCase(), repo]));
  return names.map((name) => {
    const found = listed.get(name.toLowerCase());
    if (found === undefined) {
      const message = `This installation does not cover ${name}`;
      throw new WorkerError(409, "REPO_NOT_IN_INSTALLATION", message);
    }
    if (typeof found.id !== "number") {
      throw new WorkerError(502, "GITHUB_UNAVAILABLE", "GitHub returned no repository");
    }
    return { id: found.id, repo: found.fullName };
  });
}
