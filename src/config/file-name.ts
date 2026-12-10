// Where a repository keeps its Nibfin settings (Proposal R7.1, R7.2). Core and the
// Worker both use these, so this imports nothing from Node, which the Worker bundle does
// not run on.

export const configFileName = ".nibfin/settings.json";

/** Where the settings were before; it is never read as settings, only looked for. */
export const legacyConfigFileName = ".nibfin.json";

/** What is wrong with a repository that has only the old file. */
export const movedConfigMessage =
  `${legacyConfigFileName} in the repository root is no longer read; ` +
  `move it to ${configFileName}.`;
