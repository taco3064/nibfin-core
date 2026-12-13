// The read-only MCP tool `view_delivered` (Proposal R14.28): how many Issues were closed
// with `delivered` on each day of a period, in each repository the user can see where
// the Nibfin App is installed. It reads GitHub live with the user's token and stores
// nothing. It opens the delivered trend card of the in-chat view (R14.29).
import {
  type Delivery,
  hasRoom,
  installationRepos,
  searchDelivered,
  type ScopeRepo,
} from "./delivered-read.ts";
import {
  accessibleRepos,
  maxInstallationPages,
  type UserInstallation,
  userInstallations,
} from "./github-user.ts";
import { perPage } from "./github.ts";
import { WorkerError } from "./http.ts";
import { askInstallation } from "./installation-object.ts";
import {
  type Arguments,
  chosenInstallation,
  inputs,
  org,
  type Tool,
  type ToolContext,
} from "./mcp-tools.ts";
import { viewResult } from "./mcp-view-tools.ts";
import type { Project } from "./proposal/index.ts";
import { repository } from "./repo-name.ts";
import { notFound } from "./repo-reads.ts";
import { counted, OutOfRoom } from "./subrequests.ts";
import { type OpError, outOfRoom, unread } from "./view-errors.ts";
import { addDays, dateOf, dayMs, startOf, zoneOf } from "./zoned-days.ts";

/** The most calendar days of one period. */
const maxDays = 14;
/** The days of a period whose start is not given, its last day included. */
const defaultDays = 7;

const listingCapped: OpError = {
  code: "LISTING_CAPPED",
  message: "Not every installation or repository was listed, as the page cap cut it",
};

type DeliveredArguments = Omit<Arguments, "from" | "to"> & {
  from?: string;
  to?: string;
  time_zone?: string;
};

const invalid = (message: string) => new WorkerError(400, "INVALID_ARGUMENT", message);

const noRoom = () => new WorkerError(
  503, "TRY_AGAIN", "This request has no GitHub call left; call again");

/** An RFC 3339 date-time with its offset, or a date alone. */
const timePattern = new RegExp(
  "^(\\d{4}-\\d{2}-\\d{2})" +
  "(T([01]\\d|2[0-3]):[0-5]\\d:[0-5]\\d(\\.\\d+)?" +
  "(Z|[+-]([01]\\d|2[0-3]):[0-5]\\d))?$",
  "i");

/**
 * The instant `value` names. A date alone is its first instant in `zone`, or with
 * `end` its last.
 */
function instant(name: string, value: string, zone: string, end: boolean): number {
  const [, date, time] = timePattern.exec(value) ?? [];
  const midnight = Date.parse(`${date}T00:00:00Z`);
  // A day its month does not have, as 30 February, does not come back as it was.
  if (Number.isNaN(midnight) || !new Date(midnight).toISOString().startsWith(date)) {
    throw invalid(`\`${name}\` must be an RFC 3339 time with its offset, or a date`);
  }
  if (time !== undefined) {
    return Date.parse(value.toUpperCase());
  }
  return end ? startOf(addDays(date, 1), zone) - 1 : startOf(date, zone);
}

interface Period {
  from: number;
  to: number;
  zone: string;
  /** The local dates of the period, oldest first. */
  dates: string[];
}

function periodOf(args: DeliveredArguments, now: number): Period {
  const zone = zoneOf(args.time_zone);
  const to = args.to === undefined ? now : instant("to", args.to, zone, true);
  const from = args.from === undefined
    ? startOf(addDays(dateOf(to, zone), 1 - defaultDays), zone)
    : instant("from", args.from, zone, false);
  if (from > to) {
    throw invalid("`from` is after `to`");
  }
  const first = dateOf(from, zone);
  const days = (Date.parse(dateOf(to, zone)) - Date.parse(first)) / dayMs + 1;
  if (days > maxDays) {
    throw invalid(`A period covers at most ${maxDays} days; this one has ${days}`);
  }
  const dates = Array.from({ length: days }, (_, i) => addDays(first, i));
  return { from, to, zone, dates };
}

/** One search to make, and the repositories whose results count. */
interface Target {
  qualifier: string;
  repos: ScopeRepo[];
}

interface Reads {
  deliveries: Delivery[];
  /** Why the counts may not be all, by code. */
  problems: Map<string, OpError>;
  /** The repositories in scope: the name shown, by the name without case. */
  names: Map<string, string>;
}

/** Searches `target`; false when no further search can be made. */
async function search(
  context: ToolContext,
  token: string,
  period: Period,
  target: Target,
  reads: Reads,
): Promise<boolean> {
  if (target.repos.length === 0) {
    return true;
  }
  for (const { fullName } of target.repos) {
    reads.names.set(fullName.toLowerCase(), fullName);
  }
  const { deliveries, problems } = await searchDelivered(
    counted(context.deps, context.count), token, context.count, target.qualifier,
    period.from, period.to);
  for (const delivery of deliveries) {
    reads.deliveries.push(delivery);
  }
  for (const problem of problems) {
    reads.problems.set(problem.code, problem);
  }
  return !problems.some(
    ({ code }) => code === "SUBREQUESTS_LIMITED" || code === "RATE_LIMITED");
}

const qualifierOf = ({ account }: UserInstallation) =>
  `${account.type === "Organization" ? "org" : "user"}:${account.login}`;

interface Scope {
  org?: string;
  project?: string;
  repo?: string;
}

/** `context` whose GitHub calls are counted, once one more of them fits. */
function scoped(context: ToolContext): ToolContext {
  if (!hasRoom(context.count)) {
    throw noRoom();
  }
  return { ...context, deps: counted(context.deps, context.count) };
}

async function repoScope(
  context: ToolContext,
  token: string,
  args: DeliveredArguments,
  reads: Reads,
): Promise<{ scope: Scope; target: Target }> {
  const repo = repository(args.repo!);
  const [owner] = repo.split("/");
  if (args.org !== undefined && args.org.toLowerCase() !== owner.toLowerCase()) {
    throw invalid("`org` is not the owner of `repo`");
  }
  const shown = await chosenInstallation(scoped(context), token, owner);
  const { found, complete } =
    await accessibleRepos(scoped(context).deps, token, shown.id, [repo]);
  const listed = found.get(repo);
  if (listed === undefined) {
    if (complete) {
      throw notFound();
    }
    reads.problems.set(listingCapped.code, listingCapped);
  }
  const name = listed?.fullName ?? repo;
  return {
    scope: { org: shown.account.login, repo: name },
    target: { qualifier: `repo:${name}`, repos: listed === undefined ? [] : [listed] },
  };
}

async function projectScope(
  context: ToolContext,
  token: string,
  args: DeliveredArguments,
  reads: Reads,
): Promise<{ scope: Scope; target: Target }> {
  const { env, origin, count } = context;
  const shown = await chosenInstallation(scoped(context), token, args.org);
  // The call to the installation's object is one subrequest too.
  scoped(context);
  count.used += 1;
  const answer = await askInstallation(env, origin, shown.id, token, "/projects");
  const project = (answer as { projects: Project[] }).projects
    .find(({ id }) => id === args.project);
  if (project === undefined) {
    const message =
      "There is no such project, or you can read none of its repositories";
    throw new WorkerError(404, "PROJECT_UNKNOWN", message);
  }
  // Matched by id, so a repository renamed since it joined the project still counts.
  const { found, complete } = await accessibleRepos(
    scoped(context).deps, token, shown.id, project.repos.map(({ id }) => id));
  if (!complete) {
    reads.problems.set(listingCapped.code, listingCapped);
  }
  return {
    scope: { org: shown.account.login, project: project.id },
    target: { qualifier: qualifierOf(shown), repos: [...found.values()] },
  };
}

/** Lists and searches the installations in turn; answers the scope resolved. */
async function installationsScope(
  context: ToolContext,
  token: string,
  args: DeliveredArguments,
  period: Period,
  reads: Reads,
): Promise<Scope> {
  let installations: UserInstallation[];
  if (args.org === undefined) {
    installations = await userInstallations(scoped(context).deps, token);
    if (installations.length >= maxInstallationPages * perPage) {
      reads.problems.set(listingCapped.code, listingCapped);
    }
    installations.sort((a, b) => a.id - b.id);
  } else {
    installations = [await chosenInstallation(scoped(context), token, args.org)];
  }
  for (const [index, shown] of installations.entries()) {
    let listed: Awaited<ReturnType<typeof installationRepos>>;
    if (index === 0) {
      listed = await installationRepos(scoped(context).deps, token, shown.id);
    } else if (!hasRoom(context.count)) {
      reads.problems.set(outOfRoom.code, outOfRoom);
      break;
    } else {
      // What the earlier installations answered is kept when this one cannot be read.
      try {
        listed = await installationRepos(
          counted(context.deps, context.count), token, shown.id);
      } catch (error) {
        const problem = unread(error);
        reads.problems.set(problem.code, problem);
        continue;
      }
    }
    if (!listed.complete) {
      reads.problems.set(listingCapped.code, listingCapped);
    }
    const target = { qualifier: qualifierOf(shown), repos: listed.repos };
    if (!await search(context, token, period, target, reads)) {
      break;
    }
  }
  return args.org === undefined ? {} : { org: installations[0].account.login };
}

/** Resolves the scope `args` name and searches it. */
async function readScope(
  context: ToolContext,
  token: string,
  args: DeliveredArguments,
  period: Period,
  reads: Reads,
): Promise<Scope> {
  if (args.repo === undefined && args.project === undefined) {
    return installationsScope(context, token, args, period, reads);
  }
  const resolve = args.repo === undefined ? projectScope : repoScope;
  const { scope, target } = await resolve(context, token, args, reads);
  await search(context, token, period, target, reads);
  return scope;
}

/** `counts` as a list in the order of the repositories' names. */
const byName = (counts: ReadonlyMap<string, number>) =>
  [...counts].sort(([a], [b]) => a.localeCompare(b, "en"));

const add = (counts: Map<string, number>, repo: string) =>
  counts.set(repo, (counts.get(repo) ?? 0) + 1);

/** The counts of `reads` by day and repository, and the text that says them. */
function report(period: Period, scope: Scope, reads: Reads): object {
  const { from, to, zone, dates } = period;
  const totals = new Map<string, number>();
  const byDay = new Map(dates.map((date) => [date, new Map<string, number>()]));
  for (const { closedAt, repo } of reads.deliveries) {
    const name = reads.names.get(repo);
    if (name === undefined || closedAt < from || closedAt > to) {
      continue;
    }
    const day = byDay.get(dateOf(closedAt, zone));
    if (day !== undefined) {
      add(day, name);
      add(totals, name);
    }
  }
  const incomplete = [...reads.problems.values()];
  const complete = incomplete.length === 0;
  const sum = (counts: Map<string, number>) =>
    [...counts.values()].reduce((a, b) => a + b, 0);
  const days = [...byDay].map(([date, counts]) => ({
    date,
    total: sum(counts),
    repos: byName(counts).map(([repo, count]) => ({ repo, count })),
    complete,
    ...(complete ? {} : { incomplete }),
  }));
  const data = {
    from: new Date(from).toISOString(),
    to: new Date(to).toISOString(),
    time_zone: zone,
    scope,
    total: sum(totals),
    repos: byName(totals).map(([repo, total]) => ({ repo, total })),
    days,
    complete,
  };
  const codes = incomplete.map(({ code }) => code).join(", ");
  const listed = (counts: [string, number][]) =>
    counts.map(([repo, count]) => `${repo} ${count}`).join(", ");
  const text = [
    `Delivered from ${data.from} to ${data.to} (${zone}): ${data.total}` +
      `${complete ? "" : ", incomplete"}.`,
    ...days.map(({ date, total, repos }) =>
      `${date}: ${total}` +
      (repos.length === 0
        ? ""
        : ` (${repos.map(({ repo, count }) => `${repo} ${count}`).join(", ")})`) +
      (complete ? "" : `; incomplete: ${codes}`)),
    `By repository: ${listed(byName(totals)) || "none"}.`,
  ].join("\n");
  return viewResult(text, data);
}

async function viewDelivered(
  context: ToolContext,
  token: string,
  args: DeliveredArguments,
): Promise<object> {
  if (args.project !== undefined && args.repo !== undefined) {
    throw invalid("Give `project` or `repo`, not both");
  }
  const period = periodOf(args, context.deps.now());
  const reads: Reads = { deliveries: [], problems: new Map(), names: new Map() };
  let scope: Scope;
  try {
    scope = await readScope(context, token, args, period, reads);
  } catch (error) {
    // Retries used the last subrequests before the scope was known.
    throw error instanceof OutOfRoom ? noRoom() : error;
  }
  return report(period, scope, reads);
}

export const deliveredTool: Tool = {
  definition: {
    name: "view_delivered",
    description: "How many Issues were delivered on each day of a period, in total " +
      "and by repository. Only Issues closed with `delivered` count, not pull " +
      `requests. The period is at most ${maxDays} days; without \`from\` and \`to\` ` +
      `it is the last ${defaultDays} days including today. Pass the user's IANA time ` +
      "zone as `time_zone`: without it the days are UTC days. Without `org`, " +
      "`project` or `repo`, every installation of the Nibfin App you reach counts; " +
      "each of them narrows that to one installation, and only one of `project` and " +
      "`repo` may be given. A day with `complete: false` holds only what was read, " +
      "for the reason under `incomplete`: show it as incomplete and do not estimate " +
      "or fill in its count.",
    inputSchema: inputs({
      from: {
        type: "string",
        minLength: 1,
        description: "The period's start: an RFC 3339 time with its offset, or a date",
      },
      to: {
        type: "string",
        minLength: 1,
        description: "The period's end, as `from`; a date includes that day. Now " +
          "without it",
      },
      time_zone: {
        type: "string",
        minLength: 1,
        description: "The user's IANA time zone, as `Asia/Taipei`; UTC without it",
      },
      org: {
        ...org,
        description: "Only the installation on this account; the account `project` " +
          "is looked up in, the signed-in user without it",
      },
      project: {
        type: "string",
        pattern: "^[A-Za-z0-9-]+$",
        description: "The project's id, as `projects` lists it",
      },
      repo: {
        type: "string",
        minLength: 1,
        description: "Only this OWNER/REPO",
      },
    }),
    annotations: { readOnlyHint: true },
  },
  run: (context, token, args) =>
    viewDelivered(context, token, args as DeliveredArguments),
};
