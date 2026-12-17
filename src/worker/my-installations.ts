// `GET /installations`, the one request about a user and no single installation: which
// installations of this App hold the user's registrations or hosts. The MCP tool
// `stations` asks the same. Only the objects of installations the user reaches are
// asked, each only about that user (R2.13), and nothing is stored.
import { type UserInstallation, userInstallations, userOf } from "./github-user.ts";
import type { GitHubDeps } from "./github.ts";
import { noAnswerCode } from "./bounded-forward.ts";
import { json, quotaCode, WorkerError } from "./http.ts";
import { userToken } from "./identify.ts";

/** Carries the identified user to an object; only the entry builds such a request. */
export const userHeader = "x-nibfin-user";
/**
 * Says that the user is the installation's admin, who is told of every registered
 * repository; only the entry sets it, after checking the role.
 */
export const adminHeader = "x-nibfin-admin";

/**
 * The most installations asked for one request: with the user's reads and their retries
 * this stays within the 50 subrequests of a Workers Free request.
 */
export const maxAskedInstallations = 30;

/** What one installation holds of a user. */
interface Registrations {
  id: number;
  account: UserInstallation["account"];
  repos: string[];
  hosts: string[];
}

/**
 * What each of the installations `asked`, which the user reaches, holds of user
 * `userId`, leaving out those that hold nothing. An object's answer that its quota is
 * used up is returned as it is. In the installations named in `adminOf`, of which the
 * user is the admin, `repos` holds every user's registrations (R14.17); `hosts` stays
 * the user's own.
 */
export async function registrationsIn(
  origin: string,
  userId: number,
  asked: readonly UserInstallation[],
  ask: (id: number, request: Request) => Promise<Response>,
  adminOf?: ReadonlySet<number>,
): Promise<Registrations[] | Response> {
  const installations: Registrations[] = [];
  for (const { id, account } of asked) {
    const url = new URL(`/installations/${id}/mine`, origin);
    const headers = new Headers({ [userHeader]: String(userId) });
    if (adminOf?.has(id) === true) {
      headers.set(adminHeader, "1");
    }
    const answer = await ask(id, new Request(url, { headers }));
    if (!answer.ok) {
      // A used up quota, or an object that gave no answer in time, is told as it was.
      const body = await answer.clone().json().catch(() => undefined) as
        { code?: unknown } | undefined;
      if (body?.code === quotaCode || body?.code === noAnswerCode) {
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
  return installations;
}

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
  const installations = await registrationsIn(request.url, user.id, asked, ask);
  if (installations instanceof Response) {
    return installations;
  }
  const complete = reached.length <= maxAskedInstallations;
  return json(200, { installations, complete });
}
