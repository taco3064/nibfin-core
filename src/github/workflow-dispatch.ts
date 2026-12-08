import type { GitHubClient } from "./client.ts";
import { read } from "./errors.ts";
import type { Repo } from "./repo.ts";

/** `GET /repos/{owner}/{repo}`; within a run the read cache shares one request. */
async function readRepo(client: GitHubClient, repo: Repo) {
  const { data } = await read(`read ${repo.owner}/${repo.repo}`, () =>
    client.request("GET /repos/{owner}/{repo}", { ...repo }),
  );
  return data;
}

/** The default branch of `repo`. */
export async function readDefaultBranch(client: GitHubClient, repo: Repo) {
  return (await readRepo(client, repo)).default_branch;
}

/** The login of `repo`'s owner and whether it is a user (not an organisation). */
export async function readRepoOwner(client: GitHubClient, repo: Repo) {
  const { owner } = await readRepo(client, repo);
  return { login: owner.login, isUser: owner.type === "User" };
}

/** The user id of `repo`'s owner (`owner.id`; an organisation's id when it owns it). */
export async function readRepoOwnerId(client: GitHubClient, repo: Repo): Promise<number> {
  return Number((await readRepo(client, repo)).owner.id);
}
