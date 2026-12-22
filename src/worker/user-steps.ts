// Plain-words text for the two kinds of step an MCP reply may name: a step that creates
// a repository, changes repository settings or changes a protected path (done in the
// user's own Claude Code with the Nibfin MCP plugin, as a maintenance pull request for
// a protected path), and a step only the user can take (a page link or a terminal
// command). Pure string builders, so every reply words these steps the same way.

/** A step done in the user's own Claude Code, with the sentence to say to it. */
export function claudeCodeStep(
  { what, say, maintenancePr }: { what: string; say: string; maintenancePr: boolean },
): string {
  return `${what} is done in your own Claude Code with the Nibfin MCP plugin ` +
    `installed. Say to it, as written: "${say}"` +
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

/** The steps to set up a user's first station and have it serve `account`. */
export function firstStationSteps(account: string): string[] {
  return [
    userOnlyStep({ what: "install gh", link: "https://cli.github.com" }),
    userOnlyStep({ what: "sign in to GitHub", command: "gh auth login" }),
    userOnlyStep({
      what: "install the Nibfin extension",
      command: "gh extension install taco3064/gh-nibfin",
    }),
    userOnlyStep({
      what: "add your first station",
      command: "gh nibfin station add claude",
    }),
    userOnlyStep({
      what: `make the station serve ${account}; run it inside a checkout of a ` +
        `repository of ${account}`,
      command: "gh nibfin init",
    }),
  ];
}
