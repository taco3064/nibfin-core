// A repository's GitHub id, which projects hold their repositories by, while a job
// knows its repository by name only.
import type { Config } from "./config.ts";
import { installationOf, mint } from "./github-app.ts";
import { call, type GitHubDeps, record, unavailable } from "./github.ts";
import { WorkerError } from "./http.ts";

/**
 * The GitHub id of the repository `repo` (`owner/name`), read with a token that is
 * narrowed to it and may only read its metadata. The token is neither answered,
 * stored nor logged. At most 3 calls.
 */
export async function repoIdOf(
  deps: GitHubDeps,
  config: Config,
  installation: number,
  repo: string,
): Promise<number> {
  const { name, jwt, id } = await installationOf(deps, config, installation, repo);
  const permissions = { metadata: "read" } as const;
  const { token } = await mint(deps, jwt, id, { repositories: [name], permissions });
  const path = `/repos/${repo.split("/").map(encodeURIComponent).join("/")}`;
  let answer: Awaited<ReturnType<typeof call>>;
  try {
    answer = await call(deps, { method: "GET", path, auth: token });
  } catch (error) {
    throw unavailable("Reading the repository", error, "installation");
  }
  const { id: repoId } = record(answer.data);
  if (typeof repoId !== "number") {
    throw new WorkerError(502, "GITHUB_UNAVAILABLE", "GitHub returned no repository");
  }
  return repoId;
}
