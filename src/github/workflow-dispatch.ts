import type { GitHubClient } from "./client.ts";
import { read } from "./errors.ts";
import type { Repo } from "./repo.ts";
import { write } from "./write.ts";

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

/** The user id of `repo`'s owner (`owner.id`; an organisation's id when it owns it). */
export async function readRepoOwnerId(client: GitHubClient, repo: Repo): Promise<number> {
  return Number((await readRepo(client, repo)).owner.id);
}

/**
 * Sends the `repository_dispatch` event `eventType` to `repo` with `payload` as its
 * `client_payload`. It cannot be confirmed by a re-read, and a repeated event is
 * harmless (a repeated retest), so any failure is re-sent
 * without a pre-read up to `maxRetries` times. Then no response or a 5xx is
 * `GITHUB_WRITE_UNCONFIRMED`, any other failure `GITHUB_WRITE_REJECTED`.
 */
export async function dispatchRepository(
  client: GitHubClient,
  repo: Repo,
  eventType: string,
  payload: Readonly<Record<string, unknown>>,
): Promise<void> {
  await write(
    client,
    `send ${eventType} to ${repo.owner}/${repo.repo}`,
    async () => {
      await client.request("POST /repos/{owner}/{repo}/dispatches", {
        ...repo,
        event_type: eventType,
        client_payload: payload,
      });
    },
    { confirm: () => Promise.resolve(undefined) },
  );
}
