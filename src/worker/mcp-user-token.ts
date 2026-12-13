// A user access token of the Nibfin App sent straight to `/mcp` as the Bearer (Proposal
// R14.27). GitHub's "Check a token", asked with the App's own credentials, says whether
// the token belongs to this App and whose it is. The token is used for that request only:
// neither it nor the client secret is stored, logged, put in an error or returned.
import type { McpConfig } from "./config.ts";
import { call, type GitHubDeps, record, unavailable } from "./github.ts";
import { WorkerError } from "./http.ts";

const invalid = () =>
  new WorkerError(401, "USER_TOKEN_INVALID", "GitHub did not accept the token");

/**
 * The GitHub user of `token`. A token of another App, or one that is invalid or has
 * expired, is `401 USER_TOKEN_INVALID`.
 */
export async function appUserOf(
  deps: GitHubDeps,
  { clientId, clientSecret }: McpConfig,
  token: string,
): Promise<{ id: number; login: string }> {
  let answer;
  try {
    answer = await call(deps, {
      method: "POST",
      path: `/applications/${encodeURIComponent(clientId)}/token`,
      auth: btoa(`${clientId}:${clientSecret}`),
      scheme: "Basic",
      body: { access_token: token },
    }, true);
  } catch (error) {
    // A 401 here refuses the App's client ID and secret, not the user's token.
    throw unavailable("Checking the token", error, "app");
  }
  if (answer.status === 404) {
    throw invalid();
  }
  const { user, app, expires_at: expiresAt } = record(answer.data);
  const { id, login } = record(user);
  const expired = typeof expiresAt === "string" && Date.parse(expiresAt) <= deps.now();
  if (
    typeof id !== "number" || typeof login !== "string" ||
    record(app).client_id !== clientId || expired
  ) {
    throw invalid();
  }
  return { id, login };
}
