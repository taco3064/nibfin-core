// The repositories a registration code can name (R5.99), and the rules of a station
// registered with such a code, called a limited station here: it serves those
// repositories and nothing else (R5.102). A named repository is held by GitHub's id, so
// that a rename or a reused name never changes which repository is meant.
import type { Config } from "./config.ts";
import { appJwt } from "./app-jwt.ts";
import { installedRepos, mint } from "./github-app.ts";
import type { GitHubDeps } from "./github.ts";
import { WorkerError } from "./http.ts";
import { repoName } from "./registry.ts";

export interface NamedRepo {
  /** GitHub's id of the repository. */
  id: number;
  /** `owner/name` when the code was created. */
  repo: string;
}

/**
 * Whether the list of a limited station holds the repository `repo`, whose
 * registrations have the ids `ids`. When one of them has an id, the ids decide. When
 * none has one, for example because nobody has it registered any more, the name the
 * list stored decides.
 */
export function holdsRepo(
  list: readonly NamedRepo[],
  repo: string,
  ids: Iterable<number | undefined>,
): boolean {
  const known = new Set([...ids].filter((id) => id !== undefined));
  const name = repo.toLowerCase();
  return list.some((named) =>
    known.size > 0 ? known.has(named.id) : named.repo.toLowerCase() === name);
}

/**
 * Whether a limited station serves a repository, given the registration of that name by
 * the code's creator: it must exist, and its id must be in the list.
 */
export function servesRepo(
  list: readonly NamedRepo[],
  registration: { repoId?: number } | undefined,
): boolean {
  return list.some((named) => named.id === registration?.repoId);
}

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
