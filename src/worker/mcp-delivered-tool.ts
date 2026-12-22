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
  maxInstallationPages,
  type UserInstallation,
  userInstallations,
} from "./github-user.ts";
import { perPage } from "./github.ts";
import { WorkerError } from "./http.ts";
import {
  type Arguments,
  chosenInstallation,
  inputs,
  org,
  type Tool,
  type ToolContext,
} from "./mcp-tools.ts";
import { labels } from "./mcp-card-text.ts";
import { viewResult } from "./mcp-view-tools.ts";
import { counted, OutOfRoom } from "./subrequests.ts";
import {
  listingCapped,
  noRoom,
  projectInScope,
  repoInScope,
  scoped,
} from "./tool-scope.ts";
import { type OpError, outOfRoom, unread } from "./view-errors.ts";
import { dateOf, defaultDays, type Period, zonedPeriod } from "./zoned-days.ts";

/** The most calendar days of one period. */
const maxDays = 14;

type DeliveredArguments = Omit<Arguments, "from" | "to"> & {
  from?: string;
  to?: string;
  time_zone?: string;
};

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

async function repoScope(
  context: ToolContext,
  token: string,
  args: DeliveredArguments,
  reads: Reads,
): Promise<{ scope: Scope; target: Target }> {
  const { installation, name, repo, capped } =
    await repoInScope(context, token, args.repo!, args.org);
  if (capped) {
    reads.problems.set(listingCapped.code, listingCapped);
  }
  return {
    scope: { org: installation.account.login, repo: name },
    target: { qualifier: `repo:${name}`, repos: repo === undefined ? [] : [repo] },
  };
}

async function projectScope(
  context: ToolContext,
  token: string,
  args: DeliveredArguments,
  reads: Reads,
): Promise<{ scope: Scope; target: Target }> {
  const { installation, project, repos, capped } =
    await projectInScope(context, token, args.project!, args.org);
  if (capped) {
    reads.problems.set(listingCapped.code, listingCapped);
  }
  return {
    scope: { org: installation.account.login, project: project.id },
    target: { qualifier: qualifierOf(installation), repos },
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
    const message = "Give `project` or `repo`, not both";
    throw new WorkerError(400, "INVALID_ARGUMENT", message);
  }
  const period = zonedPeriod(args, context.deps.now(), maxDays);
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
    title: "View delivered Issues",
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
      labels,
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
