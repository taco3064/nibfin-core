// `GET /installed` and the MCP tool `setup`, which tell what an installation looks like
// to the calling user: whether the App is installed on an account, which of the asked
// repositories it covers, and which permissions or events the installation has yet to
// accept (R5.40, R5.80). Everything is read with the user's token or is the App's own
// registration, so it tells nothing about what the user cannot reach. No object is
// asked, nothing is stored and the token is used for this request only.
import type { Config } from "./config.ts";
import { appRegistration } from "./github-app.ts";
import { coveredRepos, type UserInstallation, userInstallations } from "./github-user.ts";
import type { GitHubDeps } from "./github.ts";
import { json, WorkerError } from "./http.ts";
import { userToken } from "./identify.ts";
import { repoName } from "./registry.ts";

/** The most repositories one request may ask about. */
const maxRepos = 30;

function queryInvalid(): WorkerError {
  const message = "Ask with an account, up to 30 repo=<owner>/<name>, or both";
  return new WorkerError(400, "QUERY_INVALID", message);
}

/** `value` as `owner/name`, or the whole query is refused. */
function askedRepo(value: string): string {
  const [owner, name, ...rest] = value.split("/");
  if (name === undefined || rest.length > 0) {
    throw queryInvalid();
  }
  try {
    return repoName(owner, name);
  } catch {
    throw queryInvalid();
  }
}

/** The account and repositories a query asks about; without one, the repos' owner. */
function asked(params: URLSearchParams): { account: string; repos: string[] } {
  const known = [...params.keys()].every((key) => key === "account" || key === "repo");
  const accounts = params.getAll("account");
  const values = params.getAll("repo");
  if (!known || accounts.length > 1 || values.length > maxRepos) {
    throw queryInvalid();
  }
  const repos = values.map(askedRepo);
  const owners = new Set(repos.map((repo) => repo.split("/")[0].toLowerCase()));
  if (accounts.length === 0 && owners.size !== 1) {
    throw queryInvalid();
  }
  const account = accounts[0] ?? repos[0].split("/")[0];
  // An account's login is held to the same characters as a repository's owner.
  askedRepo(`${account}/_`);
  return { account, repos };
}

const levels: Readonly<Record<string, number>> = { read: 1, write: 2, admin: 3 };

const levelOf = (value: string | undefined) =>
  value === undefined ? 0 : (levels[value] ?? 0);

/**
 * The organization permissions the App asks for. GitHub grants them only to an
 * installation on an organization, so a personal account has nothing to accept there.
 */
const organizationPermissions: ReadonlySet<string> = new Set(["members"]);

/**
 * What the App asks for, and applies to the installation's account, that the
 * installation has not accepted.
 */
function pendingOf(
  app: { permissions: Record<string, string>; events: string[] },
  installation: UserInstallation,
) {
  const personal = installation.account.type === "User";
  const permissions = Object.fromEntries(
    Object.entries(app.permissions).filter(([name, level]) =>
      !(personal && organizationPermissions.has(name)) &&
      levelOf(installation.permissions[name]) < levelOf(level)),
  );
  const events = app.events.filter((event) => !installation.events.includes(event));
  return { permissions, events };
}

/** Whether the installation has yet to accept something that applies to its account. */
export function waitsForAcceptance(
  app: { permissions: Record<string, string>; events: string[] },
  installation: UserInstallation,
): boolean {
  const { permissions, events } = pendingOf(app, installation);
  return Object.keys(permissions).length + events.length > 0;
}

/**
 * What the token's user sees of the App on `account`, whose installation is looked up
 * in `reached`, with which of the repositories `repos` that installation covers.
 */
export async function installedState(
  deps: GitHubDeps,
  config: Config,
  token: string,
  account: string,
  repos: string[],
  reached: readonly UserInstallation[],
) {
  const wanted = account.toLowerCase();
  const found = reached.find((item) => item.account.login.toLowerCase() === wanted);
  if (found === undefined) {
    return { account, installed: false as const };
  }
  const app = await appRegistration(deps, config);
  const covered = await coveredRepos(deps, token, found.id, repos);
  return {
    account: found.account.login,
    installed: true as const,
    installation: {
      id: found.id,
      account: found.account,
      repository_selection: found.repositorySelection,
    },
    ...covered,
    pending: pendingOf(app, found),
    ...(waitsForAcceptance(app, found) ? { accept_url: found.htmlUrl } : {}),
  };
}

export async function installed(
  deps: GitHubDeps,
  config: Config,
  request: Request,
): Promise<Response> {
  const token = userToken(request);
  const { account, repos } = asked(new URL(request.url).searchParams);
  const reached = await userInstallations(deps, token);
  return json(200,
    await installedState(deps, config, token, account, repos, reached));
}
