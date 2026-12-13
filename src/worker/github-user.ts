// The Worker's GitHub calls made with a user's token: the tokens of a user
// authorization of the App, who a token belongs to, what its user may do in a
// repository and an organization, which installations it reaches, what they accepted of
// the App and which repositories they cover. Error text never carries a token or a
// secret.
import {
  type Answer,
  call,
  CallFailed,
  type GitHubDeps,
  maxRetries,
  perPage,
  record,
  textOf,
  texts,
  textValues,
  unavailable,
} from "./github.ts";
import { WorkerError } from "./http.ts";
import { type RepositorySettings, settingsOf } from "./init-settings.ts";

/** The tokens of a user authorization of the App; lifetimes are in seconds. */
export interface UserTokens {
  accessToken: string;
  expiresIn?: number;
  refreshToken?: string;
  refreshExpiresIn?: number;
}

const tokenUrl = "https://github.com/login/oauth/access_token";

/**
 * A user access token of the App for an authorization code or a refresh token, retried
 * like every GitHub call (R4.37). GitHub tells some failures with a 200 answer holding
 * `error`, so only an answer with a token counts.
 */
export async function userTokens(
  deps: GitHubDeps,
  form: Record<string, string>,
): Promise<UserTokens> {
  for (let k = 0; k <= maxRetries; k += 1) {
    if (k > 0) {
      await deps.wait(k * k);
    }
    let data: unknown;
    try {
      const response = await deps.fetch(tokenUrl, {
        method: "POST",
        headers: {
          accept: "application/json",
          "content-type": "application/json",
          "user-agent": "nibfin-worker",
        },
        body: JSON.stringify(form),
      });
      data = response.ok ? await response.json() : undefined;
    } catch {
      data = undefined;
    }
    const answer = record(data);
    const text = (name: string) => {
      const found = answer[name];
      return typeof found === "string" ? found : undefined;
    };
    const seconds = (name: string) => {
      const found = answer[name];
      return typeof found === "number" ? found : undefined;
    };
    const accessToken = text("access_token");
    if (accessToken !== undefined) {
      return {
        accessToken,
        expiresIn: seconds("expires_in"),
        refreshToken: text("refresh_token"),
        refreshExpiresIn: seconds("refresh_token_expires_in"),
      };
    }
  }
  throw new WorkerError(502, "GITHUB_UNAVAILABLE", "GitHub issued no user token");
}

/** The GitHub user a user access token belongs to. */
export async function userOf(
  deps: GitHubDeps,
  token: string,
): Promise<{ id: number; login: string }> {
  let answer: Answer;
  try {
    answer = await call(deps, { method: "GET", path: "/user", auth: token });
  } catch (error) {
    throw unavailable("Reading the user", error);
  }
  const { id, login } = record(answer.data);
  if (typeof id !== "number" || typeof login !== "string") {
    throw new WorkerError(502, "GITHUB_UNAVAILABLE", "GitHub returned no user");
  }
  return { id, login };
}

/**
 * The token user's membership of `org` (`state` `active` or `pending`, `role`
 * `admin`, `member` or `billing_manager`), or undefined for none (404). A token that
 * may not read it is `403 ORG_MEMBERSHIP_UNREADABLE`.
 */
export async function membershipOf(
  deps: GitHubDeps,
  token: string,
  org: string,
): Promise<{ state: unknown; role: unknown } | undefined> {
  const path = `/user/memberships/orgs/${encodeURIComponent(org)}`;
  let answer: Answer;
  try {
    answer = await call(deps, { method: "GET", path, auth: token }, true);
  } catch (error) {
    if (error instanceof CallFailed && error.status === 403) {
      throw new WorkerError(
        403,
        "ORG_MEMBERSHIP_UNREADABLE",
        `The App cannot read the membership of ${org} (organization permission Members)`,
      );
    }
    throw unavailable("Reading the membership", error);
  }
  if (answer.status === 404) {
    return undefined;
  }
  const { state, role } = record(answer.data);
  return { state, role };
}

export interface RepositoryAccess extends RepositorySettings {
  /** GitHub's id of the repository, when it answers one. */
  id?: number;
  fullName: string;
  writable: boolean;
  /** Whether the user has triage or higher. */
  triage: boolean;
  admin: boolean;
  defaultBranch: string;
}

/**
 * The token user's access to the repository `repo` (`owner/name`): the name GitHub
 * answers, which differs from `repo` after a redirect for a renamed or moved one,
 * whether the user may write to it, is its admin or has triage or higher, its default
 * branch and the settings `init` changes, as far as GitHub reports them. Undefined for
 * a 404: there is no such repository, or the user cannot see it. Any other failure, a
 * 403 included, since GitHub also answers that for rate limits, says nothing about the
 * user's access.
 */
export async function repoAccess(
  deps: GitHubDeps,
  token: string,
  repo: string,
): Promise<RepositoryAccess | undefined> {
  const [owner, name] = repo.split("/");
  const path = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
  let answer: Answer;
  try {
    answer = await call(deps, { method: "GET", path, auth: token }, true);
  } catch (error) {
    throw unavailable("Reading the repository", error);
  }
  if (answer.status === 404) {
    return undefined;
  }
  const data = record(answer.data);
  const { full_name: fullName, permissions, default_branch: branch } = data;
  if (
    typeof fullName !== "string" ||
    typeof permissions !== "object" ||
    permissions === null
  ) {
    const message = "GitHub returned no repository permissions";
    throw new WorkerError(502, "GITHUB_UNAVAILABLE", message);
  }
  const { triage, push, maintain, admin } = record(permissions);
  const writable = [push, maintain, admin].includes(true);
  return {
    ...(typeof data.id === "number" ? { id: data.id } : {}),
    fullName,
    writable,
    triage: writable || triage === true,
    admin: admin === true,
    defaultBranch: textOf(branch),
    ...settingsOf(data),
  };
}

/**
 * Pages of `GET /user/installations` read, 100 a page. With the other reads that
 * identify a caller and their retries this stays, beside the offline-limit reads of
 * the same event, within 50 subrequests.
 */
export const maxInstallationPages = 3;

/**
 * The pages of the installations the token's user reaches. GitHub answers this only
 * for a user access token of the App that asks, and lists only that App's
 * installations.
 */
async function* installationPages(deps: GitHubDeps, token: string) {
  for (let page = 1; page <= maxInstallationPages; page += 1) {
    const path = `/user/installations?per_page=${perPage}&page=${page}`;
    let answer: Answer;
    try {
      answer = await call(deps, { method: "GET", path, auth: token });
    } catch (error) {
      throw unavailable("Listing the user's installations", error);
    }
    const { installations } = record(answer.data);
    if (!Array.isArray(installations)) {
      const message = "GitHub returned no installation list";
      throw new WorkerError(502, "GITHUB_UNAVAILABLE", message);
    }
    yield installations.map(record);
    if (installations.length < perPage) {
      break;
    }
  }
}

/** Whether the token's user reaches installation `id`. */
export async function reachesInstallation(
  deps: GitHubDeps,
  token: string,
  id: number,
): Promise<boolean> {
  for await (const installations of installationPages(deps, token)) {
    if (installations.some((item) => item.id === id)) {
      return true;
    }
  }
  return false;
}

/**
 * An installation the token's user reaches: the account it is on and what it has
 * accepted of the App.
 */
export interface UserInstallation {
  id: number;
  account: { login: string; type: string };
  /** The account's GitHub id, apart from `account`, which answers print. */
  accountId?: number;
  permissions: Record<string, string>;
  events: string[];
  /** The installation's settings page, where its admin accepts new permissions. */
  htmlUrl: string;
  repositorySelection: string;
}

/** Every installation of the App the token's user reaches, as far as the pages go. */
export async function userInstallations(
  deps: GitHubDeps,
  token: string,
): Promise<UserInstallation[]> {
  const reached: UserInstallation[] = [];
  for await (const installations of installationPages(deps, token)) {
    for (const item of installations) {
      const { id, account } = item;
      const { login, type, id: accountId } = record(account);
      if (
        typeof id !== "number" ||
        typeof login !== "string" ||
        typeof type !== "string"
      ) {
        const message = "GitHub returned no installation account";
        throw new WorkerError(502, "GITHUB_UNAVAILABLE", message);
      }
      reached.push({
        id,
        account: { login, type },
        ...(typeof accountId === "number" ? { accountId } : {}),
        permissions: textValues(item.permissions),
        events: texts(item.events),
        htmlUrl: textOf(item.html_url),
        repositorySelection: textOf(item.repository_selection),
      });
    }
  }
  return reached;
}

/** A repository the token's user has explicit access to, and how far. */
export interface ReachedRepo {
  id: number;
  fullName: string;
  /** Write or higher. */
  writable: boolean;
  admin: boolean;
  url: string;
  visibility: string;
  permission: string | null;
}

/** GitHub's permission flags, highest first, and what each is called. */
const roles = [
  ["admin", "ADMIN"],
  ["maintain", "MAINTAIN"],
  ["push", "WRITE"],
  ["triage", "TRIAGE"],
  ["pull", "READ"],
] as const;

/**
 * Which of the repositories `asked` (`owner/name`, matched without case, or GitHub
 * id) installation `id` covers and the token's user has explicit access to, by what
 * was asked. `complete` is false when the pages read did not hold every repository
 * and an asked one was not among them.
 */
export async function accessibleRepos(
  deps: GitHubDeps,
  token: string,
  id: number,
  asked: ReadonlyArray<string | number>,
): Promise<{ found: Map<string | number, ReachedRepo>; complete: boolean }> {
  const keyOf = (value: string | number) =>
    typeof value === "string" ? value.toLowerCase() : value;
  const missing = new Map(asked.map((value) => [keyOf(value), value]));
  const found = new Map<string | number, ReachedRepo>();
  let total = 0;
  let seen = 0;
  for (let page = 1; page <= maxInstallationPages && missing.size > 0; page += 1) {
    const query = `per_page=${perPage}&page=${page}`;
    const path = `/user/installations/${id}/repositories?${query}`;
    let answer: Answer;
    try {
      answer = await call(deps, { method: "GET", path, auth: token });
    } catch (error) {
      throw unavailable("Listing the installation's repositories", error);
    }
    const { total_count: count, repositories } = record(answer.data);
    if (typeof count !== "number" || !Array.isArray(repositories)) {
      const message = "GitHub returned no repository list";
      throw new WorkerError(502, "GITHUB_UNAVAILABLE", message);
    }
    total = count;
    seen += repositories.length;
    for (const item of repositories) {
      const listed = record(item);
      const { id: repoId, full_name: name, permissions, visibility } = listed;
      const flags = record(permissions);
      const { push, maintain, admin } = flags;
      const implied = listed.private === true ? "private" : "public";
      const repo: ReachedRepo = {
        id: typeof repoId === "number" ? repoId : 0,
        fullName: textOf(name),
        writable: [push, maintain, admin].includes(true),
        admin: admin === true,
        url: textOf(listed.html_url),
        // GitHub may leave `visibility` out, but always says `private`.
        visibility: (textOf(visibility) || implied).toUpperCase(),
        permission: roles.find(([flag]) => flags[flag] === true)?.[1] ?? null,
      };
      for (const key of [keyOf(repo.fullName), repo.id]) {
        const wanted = missing.get(key);
        if (wanted !== undefined) {
          found.set(wanted, repo);
          missing.delete(key);
        }
      }
    }
    if (repositories.length < perPage) {
      break;
    }
  }
  return { found, complete: missing.size === 0 || seen >= total };
}

/**
 * Which of the repositories `asked` (`owner/name`) installation `id` covers and the
 * token's user has explicit access to; `complete` as in `accessibleRepos`.
 */
export async function coveredRepos(
  deps: GitHubDeps,
  token: string,
  id: number,
  asked: readonly string[],
): Promise<{ repos: string[]; complete: boolean }> {
  const { found, complete } = await accessibleRepos(deps, token, id, asked);
  return { repos: [...found.keys()].map(String), complete };
}
