// The project form of `usage_summary` (Proposal R14.25): reads the usage of every
// repository of a project that the user can see where the App is installed (R14.1), in as
// many requests as it takes, and answers the sums in the last one. The sums so far travel
// in the cursor, so the client adds nothing and the Worker keeps nothing (R2.12).
import { WorkerError } from "./http.ts";
import { type ToolContext, toolResult } from "./mcp-tools.ts";
import { cursorCapped } from "./quality-tally.ts";
import { OutOfRoom } from "./subrequests.ts";
import {
  budgetSpent,
  hasUsageRoom,
  newBudget,
  type Period,
  readRepoUsage,
} from "./token-usage-read.ts";
import { listingCapped, noRoom, projectInScope } from "./tool-scope.ts";
import { botReader, notes } from "./usage-reader.ts";
import {
  addRead,
  emptyTally,
  type Failure,
  maxProjectCursor,
  type Place,
  projectCursor,
  projectTables,
  type Resumed,
  resumedProject,
  type Tally,
  tokensOf,
} from "./usage-tally.ts";

export const badProjectCursor = () => new WorkerError(
  422,
  "CURSOR_INVALID",
  "The cursor is not one of this call: send `next_cursor` as it came, with the same " +
    "`project` and `org` as the call that answered it, or without them",
);

export interface ProjectCall {
  project?: string;
  org?: string;
  cursor?: string;
}

/** The cursor of the call, once the arguments given with it name the same. */
function resumedCall({ project, org, cursor }: ProjectCall): Resumed | undefined {
  if (cursor === undefined) {
    return undefined;
  }
  const resumed = resumedProject(cursor);
  const same = (given: string | undefined, held: string) =>
    given === undefined || given.toLowerCase() === held.toLowerCase();
  if (
    resumed === undefined ||
    !same(project, resumed.project) ||
    !same(org, resumed.org)
  ) {
    throw badProjectCursor();
  }
  return resumed;
}

/** What an answer says of a repository that was not fully read. */
function reasonOf(code: Failure | "CURSOR_CAPPED", account: string): string {
  switch (code) {
    case "NOT_FOUND":
      return "The repository was not found, or you cannot see it any more";
    case "GITHUB_UNAVAILABLE":
      return "Reading its token usage failed, as GitHub did not answer";
    case "LEFT_PROJECT":
      return "It left the project while it was being read; what was counted before is " +
        "in the sums";
    case "REPO_NOT_LISTED":
      return "It is not among the repositories you can access through the Nibfin App " +
        `on the account ${account}; the list does not tell whether the App or your ` +
        "access is missing";
    case "LISTING_CAPPED":
      return listingCapped.message;
    case "CURSOR_CAPPED":
      return cursorCapped.message;
  }
}

type Scope = Awaited<ReturnType<typeof projectInScope>>;

/** The sources a request reads with. */
type Reader = Awaited<ReturnType<typeof botReader>>;

/** Why the read of one repository failed; anything else ends the whole call. */
function failureOf(error: unknown): Failure {
  if (
    error instanceof WorkerError &&
    (error.code === "NOT_FOUND" || error.code === "GITHUB_UNAVAILABLE")
  ) {
    return error.code;
  }
  throw error;
}

/** The repositories of the scope that are still to read, by id. */
const unfinished = ({ repos }: Scope, tally: Tally) => repos
  .filter(({ id }) => tally.repos.get(id)?.done !== true && !tally.failed.has(id))
  .toSorted((a, b) => a.id - b.id);

/**
 * Marks a repository that was being read and is no longer in scope; what it added to the
 * sums stays.
 */
function noteGone({ project, repos, capped }: Scope, tally: Tally): void {
  for (const { id, name, done } of tally.repos.values()) {
    if (done || tally.failed.has(id) || repos.some((repo) => repo.id === id)) {
      continue;
    }
    const unlisted = capped ? "LISTING_CAPPED" : "REPO_NOT_LISTED";
    const member = project.repos.some((repo) => repo.id === id);
    tally.failed.set(id, { name, code: member ? unlisted : "LEFT_PROJECT" });
  }
}

/**
 * Reads into `tally` as far as one request goes, the repository it was in first; answers
 * where the next request goes on inside a repository.
 */
async function readPart(
  context: ToolContext,
  scope: Scope,
  { botId, sourceOf }: Reader,
  period: Period,
  tally: Tally,
  place: Place | undefined,
): Promise<Place | undefined> {
  const budget = newBudget();
  let progressed = false;
  const first = place?.repo;
  const todo = unfinished(scope, tally)
    .toSorted((a, b) => Number(b.id === first) - Number(a.id === first));
  for (const { id, fullName } of todo) {
    if (!hasUsageRoom(context.count) || budgetSpent(budget)) {
      break;
    }
    const from = place?.repo === id
      ? place.from
      : { after: null, created: null, number: 0 };
    let read;
    try {
      read = await readRepoUsage(
        sourceOf(fullName, budget), botId, period, from, progressed);
    } catch (error) {
      // Retries used the last subrequests: the next request starts where this one did.
      if (error instanceof OutOfRoom) {
        break;
      }
      const code = failureOf(error);
      tally.failed.set(id, { name: fullName, code });
      place = undefined;
      progressed = true;
      // A call waits through one run of retries only.
      if (code !== "NOT_FOUND") {
        break;
      }
      continue;
    }
    addRead(tally, { id, name: fullName }, read);
    progressed = true;
    if (read.next !== undefined) {
      return { repo: id, from: read.next };
    }
    place = undefined;
  }
  return place;
}

/**
 * The repositories not fully read: those whose read failed, those of the project that the
 * listing of this request does not hold and, when the read `ended` early, the rest.
 */
function unreadOf(scope: Scope, tally: Tally, ended: boolean) {
  const { installation: { account }, project, repos, capped } = scope;
  const entry = (repo: string, code: Failure | "CURSOR_CAPPED") =>
    ({ repo, code, message: reasonOf(code, account.login) });
  const unlisted = project.repos.filter(({ id }) =>
    !repos.some((repo) => repo.id === id) &&
    tally.repos.get(id)?.done !== true &&
    !tally.failed.has(id));
  return [
    ...[...tally.failed.values()].map(({ name, code }) => entry(name, code)),
    ...unlisted.map(({ name }) =>
      entry(name, capped ? "LISTING_CAPPED" : "REPO_NOT_LISTED")),
    ...(ended ? unfinished(scope, tally) : [])
      .map(({ fullName }) => entry(fullName, "CURSOR_CAPPED")),
  ];
}

/**
 * One request of a project's summary. `periodFor` gives the period to read, from the
 * cursor's when the call goes on from one.
 */
export async function projectUsage(
  context: ToolContext,
  token: string,
  call: ProjectCall,
  periodFor: (held?: Period) => Period,
): Promise<object> {
  const resumed = resumedCall(call);
  const period = periodFor(resumed?.period);
  let scope: Scope;
  let reader: Reader;
  try {
    scope = await projectInScope(
      context, token, resumed?.project ?? call.project!, resumed?.org ?? call.org);
    reader = await botReader(context, token);
  } catch (error) {
    // Retries used the last subrequests before anything could be read.
    throw error instanceof OutOfRoom ? noRoom() : error;
  }
  const tally = resumed?.tally ?? emptyTally();
  noteGone(scope, tally);
  const place =
    await readPart(context, scope, reader, period, tally, resumed?.place);

  const { installation: { account }, project } = scope;
  const head = {
    org: account.login,
    project: project.id,
    since: new Date(period.since).toISOString(),
    until: new Date(period.until).toISOString(),
  };
  const next = unfinished(scope, tally).length === 0
    ? undefined
    : projectCursor({ org: head.org, project: head.project, period, place, tally });
  if (next !== undefined && next.length <= maxProjectCursor) {
    const finished =
      project.repos.filter(({ id }) => tally.repos.get(id)?.done === true).length;
    return toolResult({
      ...head,
      complete: false,
      progress: {
        repos: { finished, total: project.repos.length },
        issues_counted: projectTables(tally).issues_counted,
        tokens: tokensOf(tally),
      },
      unread: unreadOf(scope, tally, false),
      next_cursor: next,
    });
  }
  // A cursor over its cap ends the read with what it has.
  const unread = unreadOf(scope, tally, next !== undefined);
  return toolResult({
    ...head,
    complete: unread.length === 0,
    ...projectTables(tally),
    unread,
    skipped: tally.skipped,
    notes,
  });
}
