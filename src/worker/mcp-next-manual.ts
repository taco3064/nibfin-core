// The check of `next_steps` for manual Issues, the work only the user can do, that can be
// done now (Proposal R14.33, R14.38). It reads them once for all the repositories checked
// and names at most one action for them.
import type { GitHubDeps } from "./github.ts";
import { userOf } from "./github-user.ts";
import { type ManualIssue, manualIssuesOf } from "./manual-issues.ts";
import { type Action, ranks, type Unchecked } from "./mcp-next-usage.ts";
import { counted, type Subrequests, subrequestLimit } from "./subrequests.ts";
import { outOfRoom, unread } from "./view-errors.ts";

export interface ManualFound {
  actions: Action[];
  unchecked: Unchecked[];
}

/** The action for the first of the `ready` Issues, which most open Issues wait for. */
function actionFor(ready: readonly ManualIssue[], cut: boolean): Action {
  const [{ repo, number, blocking }] = ready;
  const name = `${repo}#${number}`;
  const others = ready.length - 1;
  const waiting = blocking === 0
    ? "No open Issue waits for it."
    : blocking === 1
      ? "1 open Issue waits for it."
      : `${blocking} open Issues wait for it.`;
  const reason = [
    `${name} is work only you can do, and it can be done now.`,
    waiting,
    ...(others === 0
      ? []
      : [`${others} other manual ${others === 1 ? "Issue" : "Issues"} can be done ` +
        "now too."]),
    ...(cut ? ["Not all manual Issues were read, so more may exist."] : []),
  ].join(" ");
  return {
    kind: "manual",
    rank: ranks.manual,
    repo,
    reason,
    draft: `Say to Claude: "Read ${name} and guide me through it step by step. I do ` +
      "the steps myself. Do not ask me to paste a password, token or other secret " +
      'into this conversation."',
  };
}

/**
 * Reads the manual Issues of `repos` for the user, whose `login` is read when not yet
 * known. Undefined when this request has no room for the read, so that a later one makes
 * it; any other failure is named as unchecked.
 */
export async function manualCheck(
  deps: GitHubDeps,
  token: string,
  repos: readonly string[],
  login: string | undefined,
  count: Subrequests,
): Promise<ManualFound | undefined> {
  if (count.used + (login === undefined ? 2 : 1) > subrequestLimit) {
    return undefined;
  }
  const counting = counted(deps, count);
  const failed = (error: { code: string; message: string }) =>
    error.code === outOfRoom.code
      ? undefined
      : { actions: [], unchecked: [{ check: "manual", ...error }] };
  let user = login;
  try {
    user ??= (await userOf(counting, token)).login;
  } catch (error) {
    return failed(unread(error));
  }
  const { manualIssues, manualIssuesError, manualIssuesTruncated } =
    await manualIssuesOf(counting, token, user,
      { nibfinRepos: repos.map((repo) => ({ repo })) });
  if (manualIssues === null) {
    return failed(manualIssuesError!);
  }
  const ready = manualIssues.filter((issue) => issue.ready);
  return {
    actions: ready.length === 0 ? [] : [actionFor(ready, manualIssuesTruncated)],
    unchecked: manualIssuesTruncated
      ? [{
          check: "manual",
          code: "ISSUES_TRUNCATED",
          message: "Not all manual Issues were read, so more may exist",
        }]
      : [],
  };
}
