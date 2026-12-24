// What the forms of the MCP usage tools share: the reader of the signed-in user's GitHub
// with the id of the App's bot, the period a cursor holds and the notes of an answer.
import { appSlug, botOf } from "./github-app.ts";
import type { ToolContext } from "./mcp-tools.ts";
import { counted } from "./subrequests.ts";
import { isTime } from "./tool-cursor.ts";
import { noRoom } from "./tool-scope.ts";
import { type Budget, hasUsageRoom, type Period, UsageSource } from
  "./token-usage-read.ts";

/** The longest period a summary adds up. */
export const maxPeriod = 7 * 24 * 60 * 60_000;

export const notes = [
  "Token counts only, no money.",
  "A row sums every model of its runs, so per-model token counts are not available.",
  "Numbers are each Issue's running totals; an Issue that ran again after the period " +
    "counts in the later one.",
  "Subscription quota left and pauses inside a Job cannot be read.",
];

/** The period a cursor's `since` and `until` hold; `undefined` when it is none. */
export function heldPeriod(since: unknown, until: unknown): Period | undefined {
  if (!isTime(since) || !isTime(until)) {
    return undefined;
  }
  const period = { since: Date.parse(since), until: Date.parse(until) };
  return period.since >= period.until || period.until - period.since > maxPeriod
    ? undefined
    : period;
}

/**
 * The id of the App's bot, whose comments alone count, read once for a request, and the
 * readers of the repositories it goes through. The App names itself to its JWT only; the
 * bot is read with the user's token.
 */
export async function botReader({ deps, app, count }: ToolContext, token: string) {
  const counting = counted(deps, count);
  // Only a request that already used up its calls, as on a refreshed token, ends here.
  const needRoom = () => {
    if (!hasUsageRoom(count)) {
      throw noRoom();
    }
  };
  needRoom();
  const slug = await appSlug(counting, app);
  needRoom();
  const bot = await botOf(counting, token, slug, "user");
  needRoom();
  const sourceOf = (repoName: string, budget?: Budget) =>
    new UsageSource(counting, token, count, repoName, budget);
  return { botId: bot.id, sourceOf };
}

/** The reader of `repoName` for this request and the id of the App's bot. */
export async function signedReader(
  context: ToolContext,
  token: string,
  repoName: string,
) {
  const { botId, sourceOf } = await botReader(context, token);
  return { source: sourceOf(repoName), botId };
}
