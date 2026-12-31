// The read-only MCP tool `setup`: what an account, or one repository, looks like to the
// signed-in user, and what is left of the setup: the Nibfin App, `init`, a station and
// the first Issue. Everything is read live with the user's token and nothing is stored.
// A state that could not be read is named in `unread` and never guessed: no step is
// given as done or as missing because a read failed. The reads come first, and a pure
// function turns what they found into steps.
import {
  coveredRepos,
  repoAccess,
  type UserInstallation,
  userInstallations,
  userOf,
} from "./github-user.ts";
import { installedState } from "./installed.ts";
import {
  listIsCut,
  userRegistrations,
  type UserRegistrations,
} from "./mcp-registrations.ts";
import { type Arguments, installLink, type ToolContext, toolResult } from
  "./mcp-tools.ts";
import { repository } from "./repo-name.ts";
import { counted, OutOfRoom } from "./subrequests.ts";
import { WorkerError } from "./http.ts";
import { noRoom } from "./tool-scope.ts";
import {
  collaboratorsOnlyReminder,
  firstStationSteps,
  initStep,
  pluginPage,
  proposalAdvice,
  serveStationStep,
  userOnlyStep,
} from "./user-steps.ts";
import { type OpError, unread } from "./view-errors.ts";

/** The steps of the setup, in their order. */
const order = ["install", "permissions", "cover", "init", "station", "first_issue"] as
  const;

type Step = typeof order[number];

const shortTexts: Record<Step, string> = {
  install: "Install the Nibfin App.",
  permissions: "Accept what the Nibfin App newly asks for.",
  cover: "Add the repository to the Nibfin App's installation.",
  init: "Run `init` in this chat.",
  station: "Add a station on your own machine.",
  first_issue: "Publish the first Issue in this chat.",
};

const plugin = {
  recommended: true,
  when: "The Nibfin MCP plugin for Claude Code is needed to draft a Proposal from " +
    "local code, create a repository, or change protected files or repository " +
    "settings other than those `init` sets.",
  page: pluginPage,
  skip: "If you already have it, skip this.",
};

const onlineNote = "`setup` only checks that a station is registered; `next_steps` " +
  "checks whether it is online.";

/** `done` when a step is not needed or already taken. */
type Status = "done" | "todo" | "unknown";

interface Found {
  account: string;
  repo?: string;
  installLink: string;
  /** The installation on the account, when the user reaches one. */
  installation?: UserInstallation;
  /** The accounts of the other installations the user reaches. */
  others: string[];
  /** The page where the installation accepts what waits, when something does. */
  acceptUrl?: string;
  /** Whether the installation covers `repo` and the user reaches it. */
  covered?: boolean;
  registrations?: UserRegistrations;
  /** The name GitHub now gives `repo`, when it is another. */
  renamed?: string;
  unread: Array<OpError & { account?: string }>;
}

const sameName = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** What this installation holds of the user, when it was read. */
const here = (found: Found) => found.installation === undefined
  ? undefined
  : found.registrations?.mine.get(found.installation.id);

/** Whether the user registered the repository asked for, or any; undefined if unread. */
function registeredOf(found: Found): boolean | undefined {
  const mine = here(found);
  const { repo } = found;
  return mine && (repo === undefined
    ? mine.repos.length > 0
    : mine.repos.some((name) => sameName(name, repo)));
}

function statuses(found: Found): Record<Step, Status> {
  const { installation, repo, covered, renamed, acceptUrl } = found;
  const mine = here(found);
  const registered = registeredOf(found);
  const lookupFailed = found.unread.some(({ code }) => code === "RENAME_UNREAD");
  const cover = (): Status => {
    if (repo === undefined || installation === undefined || covered === true) {
      return "done";
    }
    if (covered === false) {
      return renamed !== undefined || lookupFailed ? "unknown" : "todo";
    }
    // The list of covered repositories was not read in full. A registration shows
    // that the repository was covered.
    return registered === true ? "done" : "unknown";
  };
  const install = (): Status => {
    if (installation !== undefined) {
      return "done";
    }
    return found.unread.length > 0 ? "unknown" : "todo";
  };
  const init = (): Status => {
    if (installation === undefined) {
      return "todo";
    }
    if (registered === undefined) {
      return "unknown";
    }
    return registered ? "done" : "todo";
  };
  const station = (): Status => {
    if (mine === undefined) {
      return "unknown";
    }
    return mine.hosts.length > 0 ? "done" : "todo";
  };
  return {
    install: install(),
    permissions: acceptUrl === undefined ? "done" : "todo",
    cover: cover(),
    init: init(),
    station: station(),
    first_issue: "todo",
  };
}

/** The station step, for a user who has none registered in this installation. */
function stationText(found: Found): string {
  const account = found.installation!.account.login;
  const { mine, allRead } = found.registrations!;
  const elsewhere = [...mine.values()].some(({ hosts }) => hosts.length > 0);
  const first = () =>
    firstStationSteps(account, here(found)!.repos.length > 0).join("\n");
  if (elsewhere) {
    return `${serveStationStep(account)}\n${onlineNote}`;
  }
  if (allRead) {
    return `${first()}\n${onlineNote}`;
  }
  return "Whether you have a station in another installation could not be read " +
    "(see `unread`).\nIf you have a station:\n" +
    `${serveStationStep(account)}\nIf you have none:\n${first()}\n${onlineNote}`;
}

function installText({ account, repo, installLink: link, others }: Found): string {
  const text = userOnlyStep({ what: `install the Nibfin App on ${account}`, link });
  if (others.length === 0) {
    return text;
  }
  const without = repo === undefined ? "" : " and without `repo`";
  return `${text} You already reach the App on: ${others.slice(0, 10).join(", ")}. ` +
    `To set up one of them, call \`setup\` with it as \`org\`${without}.`;
}

function textOf(step: Step, found: Found): string {
  const { account, repo, installation } = found;
  switch (step) {
    case "install":
      return installText(found);
    case "permissions":
      return userOnlyStep({
        what: `accept what the Nibfin App asks for on ${account}`,
        link: found.acceptUrl,
      });
    case "cover":
      return userOnlyStep({
        what: `add ${repo} to the Nibfin App's installation, if it should be ` +
          "covered and is not yet, and check that you have access to it",
        link: installation!.htmlUrl,
      });
    case "init":
      return initStep(repo ?? `a repository of ${account}`);
    case "station":
      return stationText(found);
    case "first_issue":
      return "Publish the first Issue in this chat: `publish_plan` previews it and " +
        `\`publish_apply\` publishes it after you confirm. ${proposalAdvice}\n` +
        `${collaboratorsOnlyReminder(repo)}\n${onlineNote}`;
  }
}

/** Why the next step cannot be told, and what to do about it. */
function messageOf(found: Found): string {
  if (found.renamed !== undefined) {
    return `GitHub now names ${found.repo} ${found.renamed}. Call \`setup\` again ` +
      `with \`repo\` "${found.renamed}".`;
  }
  const install = found.installation === undefined
    ? " If the Nibfin App is not installed on the account, install it from " +
      `${found.installLink} .`
    : "";
  return "The next step cannot be told, because a state it depends on could not be " +
    `read (see \`unread\`). Call \`setup\` again later.${install}`;
}

/** The next step and the ones left, from what was read. */
function stepsOf(found: Found): object {
  const status = statuses(found);
  const left = order.filter((step) => status[step] !== "done");
  const [first, ...later] = left;
  const known = found.renamed === undefined && status[first] === "todo";
  return {
    next_step: known ? { step: first, text: textOf(first, found) } : null,
    steps_left: (known ? later : left)
      .map((step) => ({ step, text: shortTexts[step] })),
    unread: found.unread,
    ...(known ? {} : { message: messageOf(found) }),
    plugin,
  };
}

/** The account and repository the arguments ask about. */
function asked({ org, repo: given }: Arguments) {
  const repo = given === undefined ? undefined : repository(given);
  const owner = repo?.split("/")[0];
  if (org !== undefined && owner !== undefined && !sameName(org, owner)) {
    const message = "`org` is not the owner of `repo`";
    throw new WorkerError(400, "INVALID_ARGUMENT", message);
  }
  return { repo, account: org ?? owner };
}

export async function setup(
  context: ToolContext,
  token: string,
  args: Arguments,
): Promise<object> {
  const { app, count } = context;
  const { repo, account: named } = asked(args);
  const deps = counted(context.deps, count);
  /**
   * The reads without which there is no answer. The repository asked for is left out,
   * so that a failed read of the installation's list does not end the call.
   */
  const basic = async () => {
    const account = named ?? (await userOf(deps, token)).login;
    const reached = await userInstallations(deps, token);
    const state = await installedState(deps, app, token, account, [], reached);
    const link = await installLink(deps, app);
    return { account, reached, state, link };
  };
  const { account, reached, state, link } = await basic().catch((error: unknown) => {
    throw error instanceof OutOfRoom ? noRoom() : error;
  });
  const installation = reached.find((item) => sameName(item.account.login, account));
  const found: Found = {
    account: state.account,
    repo,
    installLink: link,
    installation,
    others: reached.filter((item) => item !== installation)
      .map((item) => item.account.login),
    unread: [],
  };
  /** Which of the repositories asked for are covered, for `repos` and `complete`. */
  let coverage: { repos: string[]; complete: boolean } | undefined;
  if (!state.installed) {
    if (listIsCut(reached)) {
      found.unread.push({
        code: "INSTALLATIONS_CUT",
        message: "Your installation list may be cut, so the App's installation on " +
          `${account} may exist`,
      });
    }
  } else {
    found.acceptUrl = state.accept_url;
    if (repo !== undefined) {
      coverage = await readCoverage(found, deps, token);
    }
    // The account's own installation first, so that the limit never leaves it out.
    found.registrations = await userRegistrations(context, [
      installation!,
      ...reached.filter((item) => item !== installation)
        .toSorted((a, b) => a.id - b.id),
    ]);
    found.unread.push(...found.registrations.unread);
    // A registration keeps the old name, so a registered one is looked up too.
    if (found.covered === false) {
      await readNewName(found, deps, token);
    }
  }
  return toolResult({ install_url: link, ...state, ...coverage, ...stepsOf(found) });
}

/**
 * Whether the installation covers the repository. When its list could not be read, or
 * not in full, that stays unknown and the list is not told as complete.
 */
async function readCoverage(
  found: Found,
  deps: ToolContext["deps"],
  token: string,
): Promise<{ repos: string[]; complete: boolean }> {
  const { id } = found.installation!;
  try {
    const read = await coveredRepos(deps, token, id, [found.repo!]);
    if (read.repos.length > 0) {
      found.covered = true;
    } else if (read.complete) {
      found.covered = false;
    } else {
      found.unread.push({
        code: "COVERAGE_INCOMPLETE",
        message: "The installation's repository list was not read in full",
      });
    }
    return read;
  } catch (error) {
    found.unread.push(unread(error));
    return { repos: [], complete: false };
  }
}

/** What GitHub now names the repository, when that is another name. */
async function readNewName(
  found: Found,
  deps: ToolContext["deps"],
  token: string,
): Promise<void> {
  const repo = found.repo!;
  // The list holds current names only, so a renamed repository is missing from it
  // under its old one. GitHub redirects that name to the current one.
  try {
    const current = (await repoAccess(deps, token, repo))?.fullName;
    if (current !== undefined && !sameName(current, repo)) {
      found.renamed = current;
    }
  } catch (error) {
    const { message } = unread(error);
    found.unread.push({ code: "RENAME_UNREAD", message });
  }
}
