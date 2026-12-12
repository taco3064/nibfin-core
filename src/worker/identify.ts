// Who asks the Nibfin Worker with a user access token of the Nibfin App, whether that
// user reaches the installation the request names (Proposal R5.104), and who is the
// installation's admin. The token is used for this request only and is never stored,
// logged or forwarded.
import type { Config } from "./config.ts";
import { type Account, appMembershipOf, installationAccount } from "./github-app.ts";
import { membershipOf, reachesInstallation, userOf } from "./github-user.ts";
import type { GitHubDeps } from "./github.ts";
import type { HostRecord } from "./hosts.ts";
import { bearer, log, WorkerError } from "./http.ts";

/** How a user access token of a GitHub App starts; no other kind of token does. */
const userTokenPrefix = "ghu_";

/** Whether the request's bearer is a user access token, as no host key is. */
export function hasUserToken(request: Request): boolean {
  return bearer(request)?.startsWith(userTokenPrefix) === true;
}

/**
 * The request's user access token. A token of another kind, such as a gh login token
 * or a personal access token, is refused before GitHub is asked anything.
 */
export function userToken(request: Request): string {
  return asUserToken(bearer(request));
}

/** `token`, if it is a user access token of a GitHub App; nothing else is accepted. */
export function asUserToken(token: string | undefined): string {
  if (token === undefined) {
    const message = "A user access token of the Nibfin App is required";
    throw new WorkerError(401, "USER_TOKEN_MISSING", message);
  }
  if (!token.startsWith(userTokenPrefix)) {
    const message = "Only a user access token of the Nibfin App is accepted";
    throw new WorkerError(401, "USER_TOKEN_REQUIRED", message);
  }
  return token;
}

/**
 * The GitHub user of `token`, who must reach `installation`: a collaborator of one of
 * its repositories does, as do the account and the members of the organization
 * (R5.57, R5.87).
 */
export async function reachingUser(
  deps: GitHubDeps,
  token: string,
  installation: number,
): Promise<{ id: number; login: string }> {
  const user = await userOf(deps, token);
  if (!(await reachesInstallation(deps, token, installation))) {
    const message = `${user.login} is not in this installation`;
    throw new WorkerError(403, "NOT_IN_INSTALLATION", message);
  }
  return user;
}

/**
 * An installation's admin is the account of a personal installation, or an active
 * admin of the organization (R5.99). `membership` reads the user's membership.
 */
export async function isAdmin(
  account: Account,
  userId: number,
  membership: () => Promise<{ state: unknown; role: unknown } | undefined>,
): Promise<boolean> {
  if (account.type === "User") {
    return userId === account.id;
  }
  const found = await membership();
  return found?.state === "active" && found.role === "admin";
}

/**
 * The user of the request's token, who must reach `installation`, a check of
 * whether that user is its admin and the installation's account; with
 * `admin` anyone else is `403 NOT_ADMIN`.
 */
export async function identify(
  config: Config,
  deps: GitHubDeps,
  request: Request,
  installation: number,
  { admin = false } = {},
) {
  const token = userToken(request);
  const account = await installationAccount(deps, config, installation);
  const user = await reachingUser(deps, token, installation);
  const admits = () =>
    isAdmin(account, user.id, () => membershipOf(deps, token, account.login));
  if (admin && !(await admits())) {
    const message = `${user.login} is not an admin of ${account.login}`;
    throw new WorkerError(403, "NOT_ADMIN", message);
  }
  return { user, isAdmin: admits, account };
}

/**
 * Whether the user of `host` is the admin of `installation`, read as the App, since a
 * host key carries no user token. A failed read answers no.
 */
export async function isAdminHost(
  config: Config,
  deps: GitHubDeps,
  installation: number,
  { userId, login }: HostRecord,
): Promise<boolean> {
  try {
    const account = await installationAccount(deps, config, installation);
    return await isAdmin(account, userId, () =>
      appMembershipOf(deps, config, installation, account.login, {
        id: userId,
        login,
      }));
  } catch (error) {
    const code = error instanceof WorkerError ? error.code : "WORKER_FAILED";
    log("ADMIN_UNREADABLE", { error: code });
    return false;
  }
}
