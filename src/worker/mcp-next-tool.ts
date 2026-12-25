// The read-only MCP tool `next_steps` (Proposal R14.33, R14.3): it checks the user's
// repositories in order of importance and names at most 3 actions, each with a reason
// and a draft the user can use as written, or says there is nothing to do now. It reads
// live with the signed-in user's own token (R14.1), stores nothing (R2.12) and runs no
// AI. Whatever it could not read is named and never guessed: an unread registration, a
// cut installation list or a failed read never leads to "set up a first station",
// "start a project" or "nothing to do". A repository asked for by its name from before a
// rename is checked under the name GitHub answers for it now. The manual Issues that can
// be done now are read once, after every repository and usage read, for all the
// repositories checked. A call that does not fit in one request's subrequests hands the
// rest to the client in one cursor: the repositories still to check, the usage read under
// way, the repositories whose manual Issues are still to be read and whether everything
// before was clean.
import { noAnswerCode } from "./bounded-forward.ts";
import { perPage } from "./github.ts";
import {
  accessibleRepos,
  maxInstallationPages,
  repoAccess,
  userInstallations,
  userOf,
} from "./github-user.ts";
import { quotaCode, WorkerError } from "./http.ts";
import { askInstallation, queueOf } from "./installation-object.ts";
import { ObjectQuota } from "./mcp-ask.ts";
import {
  type Continuation,
  continuationOf,
  cursorFor,
  maxTargets,
} from "./mcp-next-cursor.ts";
import { manualCheck, type ManualFound } from "./mcp-next-manual.ts";
import {
  type Action,
  emptyTally,
  judgedOrGap,
  minSignalRoom,
  ranks,
  readSignals,
  type Signals,
  type Unchecked,
  usageWindow,
} from "./mcp-next-usage.ts";
import {
  type Arguments,
  inputs,
  installLink,
  maxStationAsks,
  type Station,
  stationsOf,
  type Tool,
  type ToolContext,
  toolResult,
} from "./mcp-tools.ts";
import { registrationsIn } from "./my-installations.ts";
import { repository } from "./repo-name.ts";
import { counted, OutOfRoom, subrequestLimit } from "./subrequests.ts";
import { claudeCodeStep, firstStationSteps, userOnlyStep } from "./user-steps.ts";
import { type OpError, unread } from "./view-errors.ts";
import {
  issuePages,
  maxHistoryBatches,
  maxPersonPages,
  pendingStates,
  personQuery,
  statusCost,
} from "./views.ts";

/** The most actions an answer names. */
const maxActions = 3;

interface Unreadable {
  repo: string;
  message: string;
}

const invalid = (message: string) => new WorkerError(400, "INVALID_ARGUMENT", message);

/** The repair states in which a pending Issue waits for the user. */
const waits: readonly string[] = ["choose", "act"];

/** The registrations of the user one installation holds, read. */
interface Mine {
  repos: string[];
  hosts: string[];
}

type Attempt<T> = { value: T } | { error: OpError };

/** Thrown when the room left in this request cannot hold the next read. */
class Cut extends Error {}

const sameName = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const ownerOf = (repo: string) => repo.split("/")[0];

/** One page of an answer: the actions and what was not read. */
function answer(
  parts: {
    actions: Action[];
    unchecked: Unchecked[];
    unreadable: Unreadable[];
    clean: boolean;
    /** A check was not made because its action could not enter the answer. */
    skipped: boolean;
    /** The call had a `cursor`, so earlier parts hold actions not weighed here. */
    continued: boolean;
    next?: string;
  },
): object {
  const { actions, unchecked, unreadable, clean, skipped, continued, next } = parts;
  // What was skipped was never read, so only that there may be more can be said.
  const more = actions.length > maxActions || skipped;
  const nothing = next === undefined && actions.length === 0 &&
    unchecked.length === 0 && unreadable.length === 0 && clean;
  let message: string | undefined;
  if (nothing) {
    message = "The checks of this tool found nothing to do now. They do not cover " +
      "running and queued jobs: `view_repo` and `view_hosts` show those.";
  } else if (next === undefined && actions.length === 0) {
    message = "This part found nothing to do, but that does not mean there is " +
      "nothing to do: see `unchecked`, `unreadable` and the earlier parts.";
  } else if (more) {
    // In an answer of several parts, each one ranks only its own actions.
    const named = next === undefined && !continued
      ? `Only the ${maxActions} most important actions are named.`
      : `Only the ${maxActions} most important actions of this part are named, not ` +
        "of the whole check.";
    message = `${named} More may exist: others were left out, or were not checked ` +
      `because they could not be among these ${maxActions}.`;
  }
  return toolResult({
    actions: best(actions),
    more_may_exist: more,
    complete: next === undefined && unchecked.length === 0,
    unchecked,
    unreadable,
    nothing_to_do: nothing,
    ...(message === undefined ? {} : { message }),
    ...(next === undefined
      ? {}
      : {
          next_cursor: next,
          next: "More remains to be checked: call again with `cursor: next_cursor` " +
            "until no cursor is returned.",
        }),
  });
}

/** The actions of the best ranks, earlier ones first among equals. */
const best = (actions: readonly Action[]) =>
  actions.toSorted((a, b) => a.rank - b.rank).slice(0, maxActions);

/** Whether an action of `rank` could still enter an answer that holds `actions`. */
function couldEnter(rank: number, actions: readonly Action[]): boolean {
  // Only the actions that would be kept count: a worse one that is dropped anyway must
  // not get a check read that cannot enter the answer.
  const kept = best(actions);
  return kept.length < maxActions || rank < kept[maxActions - 1].rank;
}

/** The names of both lists, each once whatever its case. */
const together = (known: readonly string[], more: readonly string[]) =>
  [...new Map([...known, ...more].map((name) => [name.toLowerCase(), name])).values()];

/**
 * Reads the manual Issues of `repos` into `found` when their action could still enter
 * the answer, and otherwise marks `found` as having skipped a check. Returns the
 * repositories that are left for a later part.
 */
async function readManual(
  { deps, count }: ToolContext,
  token: string,
  repos: string[],
  login: string | undefined,
  found: ManualFound & { skipped: boolean },
): Promise<string[]> {
  if (repos.length === 0) {
    return [];
  }
  if (!couldEnter(ranks.manual, found.actions)) {
    found.skipped = true;
    return [];
  }
  const read = await manualCheck(deps, token, repos, login, count);
  if (read === undefined) {
    return repos;
  }
  found.actions.push(...read.actions);
  found.unchecked.push(...read.unchecked);
  return [];
}

/**
 * Goes on with what needs no installation or registration: a usage read that an earlier
 * part started, and the manual Issues once no repository is left to check.
 */
async function continueReads(
  context: ToolContext,
  token: string,
  { remaining, clean, signals, manual }: Continuation,
): Promise<object> {
  const found = emptyPart();
  const { actions, unchecked } = found;
  let unfinished: Signals | undefined;
  if (signals !== undefined) {
    const read = await readSignals(context, token, signals);
    if (read.kind === "again") {
      unfinished = signals;
    } else if (read.kind === "more") {
      unfinished = read.signals;
    } else if (read.kind === "error") {
      unchecked.push({ repo: signals.repo, check: "signals", ...read.error });
    } else {
      actions.push(...judgedOrGap(read.tally, signals.repo, unchecked));
    }
  }
  const left = unfinished === undefined && remaining.length === 0
    ? await readManual(context, token, manual, undefined, found)
    : manual;
  const still = clean && actions.length === 0 && unchecked.length === 0;
  const more = unfinished !== undefined || remaining.length > 0 || left.length > 0;
  return answer({
    actions,
    unchecked,
    unreadable: [],
    clean: still,
    skipped: found.skipped,
    continued: true,
    next: more
      ? cursorFor({ remaining, clean: still, signals: unfinished, manual: left })
      : undefined,
  });
}

/** The repositories asked for, checked; none when no list or an empty one is given. */
function targetsOf(repos: unknown[] | undefined): string[] {
  const names: string[] = [];
  for (const item of repos ?? []) {
    if (typeof item !== "string") {
      throw invalid("`repos` holds OWNER/REPO strings");
    }
    const name = repository(item);
    if (!names.some((known) => sameName(known, name))) {
      names.push(name);
    }
  }
  return names;
}

interface Part {
  actions: Action[];
  unchecked: Unchecked[];
  unreadable: Unreadable[];
  /** Accounts and installations whose action was already given. */
  accounts: Set<string>;
  stations: Set<number>;
  /** Current names, lower case, that were checked in place of an old one. */
  renamed: Set<string>;
  /** The checked repositories whose manual Issues are to be read. */
  manual: string[];
  /** A check was not made because its action could not enter the answer. */
  skipped: boolean;
}

const emptyPart = (): Part => ({
  actions: [],
  unchecked: [],
  unreadable: [],
  accounts: new Set(),
  stations: new Set(),
  renamed: new Set(),
  manual: [],
  skipped: false,
});

/** The parts of a project that the Proposal check reads. */
interface ProjectRepos {
  /** `name` is the name a repository had when it joined; its id stays. */
  repos: Array<{ id: number; name: string }>;
  latest: number;
}

async function nextSteps(
  context: ToolContext,
  token: string,
  args: Arguments,
): Promise<object> {
  const { deps, env, origin, count, app, userId } = context;
  const given = targetsOf(args.repos);
  let carried: Continuation | undefined;
  if (args.cursor !== undefined) {
    if (args.repos !== undefined) {
      throw invalid("`cursor` and `repos` cannot be given together");
    }
    carried = continuationOf(args.cursor);
    const { remaining, signals, manual } = carried;
    if (signals !== undefined || (remaining.length === 0 && manual.length > 0)) {
      return continueReads(context, token, carried);
    }
  }
  const counting = counted(deps, count);
  const need = (cost: number) => {
    if (count.used + cost > subrequestLimit) {
      throw new Cut();
    }
  };
  /** Runs a read; a room cut ends the target, any other failure is returned. */
  async function attempt<T>(read: () => Promise<T>): Promise<Attempt<T>> {
    try {
      return { value: await read() };
    } catch (error) {
      if (error instanceof Cut || error instanceof OutOfRoom) {
        throw new Cut();
      }
      return { error: unread(error) };
    }
  }

  // 1. The user and their installations.
  const user = await userOf(counting, token);
  const reached = await userInstallations(counting, token);
  const listCut = reached.length >= maxInstallationPages * perPage;
  const on = (account: string) =>
    reached.find((item) => sameName(item.account.login, account));

  // 2. Registrations: every reached installation is asked, those of the targets' owners
  // first, up to the limit; one failing affects only that installation.
  const wanted = carried?.remaining ?? given;
  const owners = new Set(wanted.map((name) => ownerOf(name).toLowerCase()));
  const order = reached.toSorted((a, b) =>
    Number(owners.has(b.account.login.toLowerCase())) -
      Number(owners.has(a.account.login.toLowerCase())) || a.id - b.id);
  const unchecked: Unchecked[] = [];
  const mine = new Map<number, Mine>();
  const asked = order.slice(0, maxStationAsks);
  const ask = (id: number, request: Request) => {
    if (count.used >= subrequestLimit) {
      throw new OutOfRoom();
    }
    count.used += 1;
    return queueOf(env, id).fetch(request);
  };
  for (const installation of asked) {
    const account = installation.account.login;
    const lost = (error: OpError) => unchecked.push({
      account,
      check: "registered",
      ...error,
    });
    try {
      const found = await registrationsIn(origin, userId, [installation], ask);
      if (found instanceof Response) {
        // Only a used-up quota or an object that gave no answer in time is returned.
        const { code } = await found.clone().json() as { code: unknown };
        if (code === quotaCode) {
          throw new ObjectQuota(found);
        }
        lost({
          code: noAnswerCode,
          message: "The installation did not answer in time",
        });
      } else {
        mine.set(installation.id, found[0] ?? { repos: [], hosts: [] });
      }
    } catch (error) {
      if (error instanceof ObjectQuota) {
        throw error;
      }
      lost(unread(error));
    }
  }
  const notAsked = reached.length - asked.length;
  if (notAsked > 0) {
    unchecked.push({
      check: "registered",
      code: "NOT_ASKED",
      message: `${notAsked} more installations were not asked about your registrations`,
    });
  }
  if (listCut) {
    unchecked.push({
      check: "registered",
      code: "INSTALLATIONS_CUT",
      message: "Your installation list may be cut, so more may exist",
    });
  }
  const allRead = !listCut && mine.size === reached.length;

  // 3. Targets.
  let targets: string[];
  if (carried !== undefined) {
    targets = [...carried.remaining];
  } else if (given.length > 0) {
    targets = [...given];
  } else {
    const found = new Map<string, string>();
    for (const { repos } of mine.values()) {
      for (const name of repos) {
        found.set(name.toLowerCase(), name);
      }
    }
    targets = [...found.values()].toSorted((a, b) => a.localeCompare(b));
    if (targets.length > maxTargets) {
      unchecked.push({
        check: "targets",
        code: "TOO_MANY",
        message: `${targets.length - maxTargets} repositories were not checked`,
      });
      targets = targets.slice(0, maxTargets);
    }
  }
  const part: Part = { ...emptyPart(), unchecked };
  if (carried === undefined && given.length === 0 && targets.length === 0 && allRead) {
    part.actions.push({
      kind: "start",
      rank: ranks.start,
      reason: "You have not registered any repository with Nibfin. An existing " +
        "repository is connected with init.",
      draft: claudeCodeStep({
        what: "Starting a project",
        say: "Help me start a project on Nibfin.",
        maintenancePr: false,
      }),
    });
  }

  // 4. The checks, one target at a time. Reads shared by an installation are made once.
  type Covered = Awaited<ReturnType<typeof accessibleRepos>>;
  const coverage = new Map<number, Attempt<Covered>>();
  const hostLists = new Map<number, Attempt<Station[]>>();
  const projectLists = new Map<number, Attempt<ProjectRepos[]>>();
  let pending: Attempt<Awaited<ReturnType<typeof issuePages>>> | undefined;
  let link: Attempt<string> | undefined;
  let firstSteps = false;
  const cached = async <T>(
    store: Map<number, Attempt<T>>,
    id: number,
    cost: number,
    read: () => Promise<T>,
  ) => {
    const known = store.get(id);
    if (known !== undefined) {
      return known;
    }
    need(cost);
    const found = await attempt(read);
    store.set(id, found);
    return found;
  };
  const hostsOf = (id: number) => cached(hostLists, id, statusCost, () => {
    count.used += statusCost;
    return stationsOf(context, token, id);
  });
  const projectsOf = (id: number) => cached(projectLists, id, statusCost, async () => {
    count.used += statusCost;
    const found = await askInstallation(env, origin, id, token, "/projects");
    return (found as { projects: ProjectRepos[] }).projects;
  });

  let signals: Signals | undefined;
  let stopped = -1;
  /** The current name of the target being checked, when the one asked for is old. */
  let currentName: string | undefined;

  /** `renamed`: `repo` is the current name of a target asked for by an old one. */
  async function checkTarget(
    repo: string,
    local: Part,
    renamed = false,
  ): Promise<void> {
    const owner = ownerOf(repo);
    const installation = on(owner);
    /**
     * Whether an action of `rank` could still enter the answer. Ask only for a check
     * that would otherwise be made: a no is recorded as a skipped check.
     */
    const open = (rank: number) => {
      const can = couldEnter(rank, [...part.actions, ...local.actions]);
      local.skipped ||= !can;
      return can;
    };
    const push = (action: Omit<Action, "rank">) =>
      local.actions.push({ ...action, rank: ranks[action.kind] });
    const lack = (check: string, error: OpError, account?: string) =>
      local.unchecked.push({
        ...(account === undefined ? { repo } : { account }),
        check,
        ...error,
      });

    const stationAction = (
      hosts: readonly Station[],
      account: string,
    ) => {
      const own = hosts.filter((host) => host.user_id === userId);
      if (own.some((host) => host.online)) {
        return;
      }
      if (own.length > 0) {
        push({
          kind: "station",
          account,
          reason: `Your station for ${account} is offline, so no Job can run for ` +
            "you there.",
          draft: [
            userOnlyStep({ what: "check your station", command: "gh nibfin status" }),
            userOnlyStep({
              what: "what to do for an offline station",
              link: "https://nibfin.com/cli/#an-offline-station",
            }),
          ].join("\n"),
        });
      } else if ([...mine.values()].some((found) => found.hosts.length > 0)) {
        push({
          kind: "station",
          account,
          reason: `You have a station, but it does not serve ${account} yet.`,
          draft: userOnlyStep({
            what: `make your station serve ${account}; run it inside a checkout ` +
              `of a repository of ${account}, on that station's machine`,
            command: "gh nibfin init",
          }),
        });
      } else if (!allRead) {
        lack("station", {
          code: "STATIONS_UNREAD",
          message: "A station of yours may be registered in an installation whose " +
            "registrations could not be read",
        }, account);
      } else if (!firstSteps) {
        firstSteps = true;
        push({
          kind: "station",
          account,
          reason: "You have no station yet, and Nibfin's Jobs run on a station of " +
            "yours.",
          draft: firstStationSteps(account).join("\n"),
        });
      }
    };

    const pendingChecks = (read: Attempt<Awaited<ReturnType<typeof issuePages>>>) => {
      if ("error" in read) {
        lack("pending", read.error);
        return;
      }
      const { issues, truncated, issuesError } = read.value;
      if (truncated || issuesError !== undefined) {
        lack("pending", issuesError ?? {
          code: "ISSUES_TRUNCATED",
          message: "You have more Issues than were read",
        });
        return;
      }
      const here = issues
        .filter((item) => item.issue.pending && sameName(item.repo, repo))
        .toSorted((a, b) =>
          Date.parse(a.issue.createdAt) - Date.parse(b.issue.createdAt));
      for (const { issue } of here) {
        if (issue.pendingCommentError !== undefined) {
          lack("pending", issue.pendingCommentError);
        } else if (waits.includes(String(issue.repair?.state))) {
          // A repair that is still running is left to Nibfin; only a stop that waits
          // for the user is an action.
          push({
            kind: "pending",
            repo,
            reason: `${repo}#${issue.number} stopped and is waiting for your answer.`,
            draft: `Say to Claude: "Show me why ${repo}#${issue.number} stopped and ` +
              "help me answer it.\"",
          });
        }
      }
    };

    // The App is installed. One answer per account, whatever number of its repositories
    // are checked.
    const key = owner.toLowerCase();
    const answered = installation === undefined &&
      (part.accounts.has(key) || local.accounts.has(key));
    if (answered || !open(ranks.install)) {
      return;
    }
    if (installation === undefined) {
      if (listCut) {
        local.accounts.add(key);
        lack("install", {
          code: "INSTALLATIONS_CUT",
          message: "Your installation list may be cut, so the App's installation on " +
            "this account may exist",
        }, owner);
      } else {
        link ??= await attempt(() => installLink(counting, app));
        local.accounts.add(key);
        if ("error" in link) {
          lack("install", link.error, owner);
        } else {
          push({
            kind: "install",
            account: owner,
            reason: `The Nibfin App is not installed on ${owner}, or you cannot ` +
              "reach its installation, so Nibfin cannot work in its repositories.",
            draft: userOnlyStep({
              what: `install the Nibfin App on ${owner}`,
              link: link.value,
            }),
          });
        }
      }
      return;
    }
    // The installation covers the repository.
    if (!open(ranks.cover)) {
      return;
    }
    // The shared read asks only for the targets of this call, so a current name that
    // was learnt from GitHub is read on its own.
    const listing = (names: string[]) =>
      () => accessibleRepos(counting, token, installation.id, names);
    let covered: Attempt<Covered>;
    if (renamed) {
      need(3);
      covered = await attempt(listing([repo]));
    } else {
      const same = targets.filter((name) => sameName(ownerOf(name), owner));
      covered = await cached(coverage, installation.id, 3, listing(same));
    }
    if ("error" in covered) {
      lack("cover", covered.error);
      return;
    }
    const listed = [...covered.value.found]
      .find(([name]) => sameName(String(name), repo))?.[1];
    if (listed === undefined) {
      if (!covered.value.complete) {
        lack("cover", {
          code: "COVERAGE_INCOMPLETE",
          message: "The installation's repository list was not read in full",
        });
        return;
      }
      // The list holds current names only, so a renamed repository is missing from it
      // under its old one. GitHub redirects that name to the current one.
      let unfound = false;
      if (!renamed) {
        need(2);
        const access = await attempt(() => repoAccess(counting, token, repo));
        if ("error" in access) {
          lack("cover", access.error);
          return;
        }
        unfound = access.value === undefined;
        const current = access.value?.fullName;
        if (current !== undefined && !sameName(current, repo)) {
          const key = current.toLowerCase();
          // A target under the current name is checked in its own place.
          if (
            !targets.some((name) => sameName(name, current)) && !part.renamed.has(key)
          ) {
            local.renamed.add(key);
            currentName = current;
            await checkTarget(current, local, true);
          }
          return;
        }
      }
      local.unreadable.push({
        repo,
        message: `The Nibfin App's installation on ${owner} does not cover it, or ` +
          "you have no access to it",
      });
      if (unfound) {
        // A 404 does not tell a deleted repository from a private one that cannot be
        // reached, so every case is named and adding it is asked only if it applies.
        push({
          kind: "missing",
          repo,
          reason: `GitHub does not find ${repo} for you: it was deleted, or it is ` +
            "private and either outside the Nibfin App's installation on " +
            `${owner} or not open to you.`,
          draft: userOnlyStep({
            what: `add ${repo} to the installation, only if it still exists and should ` +
              "be covered",
            link: installation.htmlUrl,
          }),
        });
        return;
      }
      push({
        kind: "cover",
        repo,
        reason: `${repo} is not covered by the Nibfin App's installation on ` +
          `${owner}, or you have no access to it.`,
        draft: userOnlyStep({
          what: `add ${repo} to the installation if it should be covered`,
          link: installation.htmlUrl,
        }),
      });
      return;
    }
    // It has been through init. Only a repository the user registered counts for their
    // manual Issues.
    const registered = mine.get(installation.id);
    const isMine = registered?.repos.some((name) => sameName(name, repo)) === true;
    const unreadRegistrations = {
      code: "REGISTRATIONS_UNREAD",
      message: "Your registrations in this installation could not be read",
    };
    if (isMine) {
      local.manual.push(repo);
    } else if (registered === undefined && open(ranks.manual)) {
      lack("manual", unreadRegistrations);
    }
    if (!isMine && open(ranks.init)) {
      if (registered === undefined) {
        lack("init", unreadRegistrations);
      } else {
        push({
          kind: "init",
          repo,
          reason: `${repo} has not been through init: you have not registered it ` +
            "with Nibfin.",
          draft: claudeCodeStep({
            what: "Setting up Nibfin in the repository",
            say: `Set up Nibfin in ${repo} with the init tool.`,
            maintenancePr: false,
          }),
        });
      }
    }
    // The user has an online station.
    const account = installation.account.login;
    if (
      !part.stations.has(installation.id) && !local.stations.has(installation.id) &&
      open(ranks.station)
    ) {
      const hosts = await hostsOf(installation.id);
      if ("error" in hosts) {
        lack("station", hosts.error, account);
      } else {
        local.stations.add(installation.id);
        stationAction(hosts.value, account);
      }
    }
    // A pending Issue waits for the user.
    if (open(ranks.pending)) {
      if (pending === undefined) {
        need(maxPersonPages + 1 + maxHistoryBatches);
        const search = `is:issue is:open label:pending assignee:${user.login}`;
        pending = await attempt(async () => {
          const found = await issuePages(
            counting, token, personQuery, { search }, maxPersonPages);
          await pendingStates(context, counting, token, found.issues);
          return found;
        });
      }
      pendingChecks(pending);
    }
    // The repository has a Proposal.
    if (open(ranks.proposal)) {
      const projects = await projectsOf(installation.id);
      if ("error" in projects) {
        lack("proposal", projects.error);
      } else if (!projects.value.some((project) =>
        project.latest > 0 &&
        project.repos.some(({ id, name }) =>
          id === listed.id || sameName(name, repo)))) {
        push({
          kind: "proposal",
          repo,
          reason: `${repo} has no Proposal in Nibfin yet, so Nibfin has no spec to ` +
            "build against. You can skip this when the product spec is kept elsewhere.",
          draft: `Say to Claude: "Help me write the Proposal for ${repo} in Nibfin."`,
        });
      }
    }
    // Usage signals, judged on the whole 7 days.
    if (open(ranks.repeat)) {
      const now = deps.now();
      const state: Signals = {
        repo,
        since: new Date(now - usageWindow).toISOString(),
        until: new Date(now).toISOString(),
        from: { after: null, created: null, number: 0 },
        tally: emptyTally(),
      };
      if (count.used + minSignalRoom > subrequestLimit) {
        signals = state;
        return;
      }
      const read = await readSignals(context, token, state);
      if (read.kind === "again") {
        signals = state;
      } else if (read.kind === "more") {
        signals = read.signals;
      } else if (read.kind === "error") {
        lack("signals", read.error);
      } else {
        local.actions.push(...judgedOrGap(read.tally, repo, local.unchecked));
      }
    }
  }

  for (const [at, repo] of targets.entries()) {
    const local = emptyPart();
    currentName = undefined;
    try {
      await checkTarget(repo, local);
    } catch (error) {
      if (!(error instanceof Cut)) {
        throw error;
      }
      // The next part goes on with the current name, so it does not read it again.
      targets[at] = currentName ?? repo;
      stopped = at;
      break;
    }
    part.actions.push(...local.actions);
    part.unchecked.push(...local.unchecked);
    part.unreadable.push(...local.unreadable);
    local.accounts.forEach((item) => part.accounts.add(item));
    local.stations.forEach((item) => part.stations.add(item));
    local.renamed.forEach((item) => part.renamed.add(item));
    part.manual.push(...local.manual);
    part.skipped ||= local.skipped;
    if (signals !== undefined) {
      stopped = at + 1;
      break;
    }
  }

  const rest = stopped < 0 ? [] : targets.slice(stopped);
  let manual = together(carried?.manual ?? [], part.manual);
  if (signals === undefined && rest.length === 0) {
    manual = await readManual(context, token, manual, user.login, part);
  }
  const clean = (carried?.clean ?? true) && part.actions.length === 0 &&
    part.unchecked.length === 0 && part.unreadable.length === 0;
  const next = signals !== undefined || rest.length > 0 || manual.length > 0
    ? cursorFor({ remaining: rest, clean, signals, manual })
    : undefined;
  return answer({
    actions: part.actions,
    unchecked: part.unchecked,
    unreadable: part.unreadable,
    clean,
    skipped: part.skipped,
    continued: carried !== undefined,
    next,
  });
}

export const nextTool: Tool = {
  definition: {
    name: "next_steps",
    title: "Suggest next steps",
    description: "Read-only: names at most 3 next actions for your Nibfin " +
      "repositories, most important first, each with a reason and a draft to use " +
      "as written, or says there is nothing to do now. Without `repos` it checks " +
      "every repository you registered. Among what it checks are the manual Issues, " +
      "which only you can do, that can be done now. It changes nothing and stores " +
      "nothing. `more_may_exist: true` means that only the 3 most important actions " +
      "are named and more may exist: others were left out, or were not checked " +
      "because they could not be among these 3. When " +
      "the check is answered in parts, the actions named are the most important " +
      "ones of that part, the last part included, not of the whole check. Show " +
      "each draft to the user as written; a sentence for Claude Code is one the " +
      "user says there. When `next_cursor` is returned, call again with " +
      "`cursor: next_cursor` until no cursor is returned. Merge the parts: keep the " +
      "3 actions with the lowest `rank` (earlier parts first when equal), and tell " +
      "the user what any part left unchecked or could not read. Tell the user that " +
      "more may exist when any part has `more_may_exist: true` or when merging left " +
      "out an action. Tell the user there " +
      "is nothing to do only when the last part answers `nothing_to_do: true`; the " +
      "tool carries the earlier parts' results forward in the cursor.",
    inputSchema: inputs({
      repos: {
        type: "array",
        maxItems: maxTargets,
        items: { type: "string" },
        description: "OWNER/REPO names to check; every repository you registered " +
          "without it. Not together with `cursor`",
      },
      cursor: {
        type: "string",
        minLength: 1,
        description: "The `next_cursor` of an incomplete answer, to go on from it",
      },
    }),
    annotations: { readOnlyHint: true },
  },
  run: nextSteps,
};
