// Who asks the Nibfin Worker with a user access token of the Nibfin App, and whether
// that user may act in the installation the request names (Proposal R5.104). The token
// is used for this request only and is never stored, logged or forwarded.
import type { Config } from "./config.ts";
import {
  type Account,
  type GitHubDeps,
  installationAccount,
  membershipOf,
  reachesInstallation,
  userOf,
} from "./github.ts";
import { bearer, WorkerError } from "./http.ts";

/** How a user access token of a GitHub App starts; no other kind of token does. */
const userTokenPrefix = "ghu_";

/**
 * The GitHub user of the request's token and the account of `installation`. The user
 * must be the account of a personal installation, or an active member of the
 * organization; with `admin` an organization takes only an active admin (R5.99). A
 * token of another kind, such as a gh login token or a personal access token, is
 * refused before GitHub is asked anything.
 */
export async function identify(
  config: Config,
  deps: GitHubDeps,
  request: Request,
  installation: number,
  admin: boolean,
): Promise<{ user: { id: number; login: string }; account: Account }> {
  const token = bearer(request);
  if (token === undefined) {
    const message = "A user access token of the Nibfin App is required";
    throw new WorkerError(401, "USER_TOKEN_MISSING", message);
  }
  if (!token.startsWith(userTokenPrefix)) {
    const message = "Only a user access token of the Nibfin App is accepted";
    throw new WorkerError(401, "USER_TOKEN_REQUIRED", message);
  }
  const account = await installationAccount(deps, config, installation);
  const user = await userOf(deps, token);
  const outside = () => new WorkerError(
    403,
    "NOT_IN_INSTALLATION",
    `${user.login} is not in the installation of ${account.login}`,
  );
  if (!(await reachesInstallation(deps, token, installation))) {
    throw outside();
  }
  if (account.type === "User") {
    if (user.id !== account.id) {
      throw outside();
    }
    return { user, account };
  }
  const membership = await membershipOf(deps, token, account.login);
  if (membership?.state !== "active") {
    throw outside();
  }
  if (admin && membership.role !== "admin") {
    const message = `${user.login} is not an active admin of ${account.login}`;
    throw new WorkerError(403, "NOT_ADMIN", message);
  }
  return { user, account };
}
