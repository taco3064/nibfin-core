// Plain-words text for the two kinds of step an MCP reply may name: a step that creates
// a repository, changes repository settings or changes a protected path (done in the
// user's own Claude Code with the Nibfin MCP plugin, as a maintenance pull request for
// a protected path), and a step only the user can take (a page link or a terminal
// command). Also the advice on when to write a Proposal, which several replies give.
// Pure strings and string builders, so every reply words these the same way.
import { issuesManual, settingsUrl } from "./init-settings.ts";

/** The Nibfin MCP plugin's page in the Claude plugin directory. */
export const pluginPage = "https://claude.ai/customize/plugins/id/" +
  "9d673008-814c-47be-8563-b7cfa7d05827%40anthropic-plugin-directory";

/** That a Proposal is not needed to start, and when writing one first helps. */
export const proposalAdvice = "A project can start without a Proposal, which can also " +
  "be written later in this chat. Writing it first is recommended for longer " +
  "development, or when many Issues are planned at once. If the product spec is kept " +
  "elsewhere, it can stay there: skip the Proposal then.";

/** A step done in the user's own Claude Code, with the sentence to say to it. */
export function claudeCodeStep(
  { what, say, maintenancePr }: { what: string; say: string; maintenancePr: boolean },
): string {
  return `${what} is done in your own Claude Code with the Nibfin MCP plugin ` +
    `installed. If it is not installed yet, add it from its page (${pluginPage}). ` +
    `Say to it, as written: "${say}"` +
    (maintenancePr
      ? " The change goes out as a maintenance pull request that you review and merge."
      : "");
}

/** A step only the user can take, given as a page link or as a terminal command. */
export function userOnlyStep(
  { what, link, command }: { what: string; link?: string; command?: string },
): string {
  const how = command === undefined
    ? `open ${link}`
    : `run \`${command}\` in your own terminal on your machine`;
  return `Only you can take this step (${what}): ${how}.`;
}

/** The step of running `init` for `target` in the chat the user is in. */
export function initStep(target: string): string {
  return `Run \`init\` in this chat for ${target}: it shows its plan first and ` +
    "applies it only after you agree.";
}

/** What a user needs before setting up a station. */
const stationNeeds = "A station needs a machine that stays on, with `gh` and " +
  "Podman installed. In its terminal you sign in to Claude and then authorize the " +
  "Nibfin App a second time. Both are separate from the sign-in of this connector.";

/**
 * The reminder, before the first Issue, of the repository setting that only the web UI
 * offers. Whether it is set cannot be read, so it is told neither as done nor missing.
 */
export function collaboratorsOnlyReminder(repo?: string): string {
  return "Before the first Issue, a reminder: let only collaborators open Issues. An " +
    "admin of the repository sets this once, in the repository's Settings: " +
    `${issuesManual}. So \`setup\` cannot tell whether it is already set; if it is, ` +
    "there is nothing to do." +
    (repo === undefined ? "" : ` The settings page: ${settingsUrl(repo)}`);
}

/** The step that has a station the user already has serve `account`. */
export function serveStationStep(account: string): string {
  return userOnlyStep({
    what: `make your station serve ${account}; run it inside a checkout ` +
      `of a repository of ${account}, on that station's machine`,
    command: "gh nibfin init",
  });
}

/**
 * The steps to set up a user's first station and have it serve `account`. `registered`
 * says that the user already registered a repository in that installation, so adding
 * the station is enough to serve it.
 */
export function firstStationSteps(account: string, registered: boolean): string[] {
  const serve = () => userOnlyStep({
    what: `make the station serve ${account}; run it inside a checkout of a ` +
      `repository of ${account}`,
    command: "gh nibfin init",
  });
  return [
    stationNeeds,
    userOnlyStep({ what: "install gh", link: "https://cli.github.com" }),
    userOnlyStep({
      what: "install Podman",
      link: "https://podman.io/docs/installation",
    }),
    userOnlyStep({
      what: "create the Podman machine, needed on Windows and macOS only; skip it " +
        "on Linux or if you have one already",
      command: "podman machine init",
    }),
    userOnlyStep({ what: "sign in to GitHub", command: "gh auth login" }),
    userOnlyStep({
      what: "install the Nibfin extension",
      command: "gh extension install taco3064/gh-nibfin",
    }),
    userOnlyStep({
      what: "add your first station",
      command: "gh nibfin station add claude",
    }),
    ...(registered ? [] : [serve()]),
  ];
}
