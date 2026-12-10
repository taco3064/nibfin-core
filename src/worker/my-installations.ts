// `GET /installations`, the one request about a user and no single installation: which
// installations of this App hold the user's registrations or hosts. Only the objects of
// installations the user reaches are asked, each only about that user (R2.13), and
// nothing is stored.
import { type GitHubDeps, userInstallations, userOf } from "./github.ts";
import { json, quotaCode, WorkerError } from "./http.ts";
import { userToken } from "./identify.ts";

/** Carries the identified user to an object; only the entry builds such a request. */
export const userHeader = "x-nibfin-user";

/**
 * The most installations asked for one request: with the user's reads and their retries
 * this stays within the 50 subrequests of a Workers Free request.
 */
export const maxAskedInstallations = 30;

export async function myInstallations(
  deps: GitHubDeps,
  request: Request,
  ask: (id: number, request: Request) => Promise<Response>,
): Promise<Response> {
  const token = userToken(request);
  const user = await userOf(deps, token);
  const reached = await userInstallations(deps, token);
  const asked = [...reached]
    .sort((a, b) => a.id - b.id)
    .slice(0, maxAskedInstallations);
  const installations = [];
  for (const { id, account } of asked) {
    const url = new URL(`/installations/${id}/mine`, request.url);
    const headers = { [userHeader]: String(user.id) };
    const answer = await ask(id, new Request(url, { headers }));
    if (!answer.ok) {
      // A used up quota is told as the object told it, with when it recovers.
      const body = await answer.clone().json().catch(() => undefined) as
        { code?: unknown } | undefined;
      if (body?.code === quotaCode) {
        return answer;
      }
      const message = "An installation could not be read";
      throw new WorkerError(500, "WORKER_FAILED", message);
    }
    const { repos, hosts } = await answer.json() as {
      repos: string[];
      hosts: string[];
    };
    if (repos.length > 0 || hosts.length > 0) {
      installations.push({ id, account, repos, hosts });
    }
  }
  const complete = reached.length <= maxAskedInstallations;
  return json(200, { installations, complete });
}
