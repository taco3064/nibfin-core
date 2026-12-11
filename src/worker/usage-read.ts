// `GET /usage?from=&to=`: the daily usage counts and totals, which only the Owner reads
// (Proposal R2.16). The Owner is the user account that owns the Nibfin App, as the App
// itself says, never a setting. This is an Owner-only maintenance request bounded by
// its date range, not an installation request. The user token is used for this request
// only and is never stored, logged or forwarded.
import type { Config } from "./config.ts";
import { appOwner } from "./github-app.ts";
import { userOf } from "./github-user.ts";
import type { GitHubDeps } from "./github.ts";
import { json, quotaCode, WorkerError } from "./http.ts";
import { userToken } from "./identify.ts";
import { addDays, dayOf, dayStart } from "./usage-days.ts";

/** The most days one request answers. */
const maxDays = 31;

const isDay = (value: string) =>
  /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(dayStart(value)) &&
  dayOf(dayStart(value)) === value;

function range(request: Request): { from: string; to: string } {
  const query = new URL(request.url).searchParams;
  const from = query.get("from") ?? "";
  const to = query.get("to") ?? "";
  const valid = [...query.keys()].sort().join() === "from,to" &&
    isDay(from) && isDay(to) && from <= to && to <= addDays(from, maxDays - 1);
  if (!valid) {
    const message = `Ask with from and to dates covering at most ${maxDays} days`;
    throw new WorkerError(400, "QUERY_INVALID", message);
  }
  return { from, to };
}

export async function usageRead(
  deps: GitHubDeps,
  config: Config,
  request: Request,
  ask: (request: Request) => Promise<Response>,
): Promise<Response> {
  const { from, to } = range(request);
  const user = await userOf(deps, userToken(request));
  const owner = await appOwner(deps, config);
  if (owner.type !== "User" || owner.id !== user.id) {
    const message = `${user.login} does not own the Nibfin App`;
    throw new WorkerError(403, "NOT_APP_OWNER", message);
  }
  const url = new URL(`/usage/days?from=${from}&to=${to}`, request.url);
  const answer = await ask(new Request(url));
  if (!answer.ok) {
    // A used up quota is told as the object told it, with when it recovers.
    const body = await answer.clone().json().catch(() => undefined) as
      { code?: unknown } | undefined;
    if (body?.code === quotaCode) {
      return answer;
    }
    throw new WorkerError(500, "WORKER_FAILED", "The counts could not be read");
  }
  return json(200, await answer.json());
}
