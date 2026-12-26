// The owner's credential helpers. Claude Code runs them in its own view, with the login
// in reach, and hands them its environment, which holds the repository's `env` values:
// `SHELLOPTS`, `NODE_OPTIONS` or an exported function would run the repository's code
// there. So a helper starts from an empty environment and gets the job's and the
// owner's values only, from a private file commands cannot see.

/** What Claude Code itself tells a proxy helper about the request. */
const toldByCli = [
  "CLAUDE_CODE_PROXY_URL",
  "CLAUDE_CODE_PROXY_HOST",
  "CLAUDE_CODE_PROXY_AUTHENTICATE",
];

export interface OwnerHelpers {
  /** The value of each helper setting of the run; empty without the owner's own. */
  settings: Record<string, string>;
  /** The content of the file those settings run. */
  script: string;
}

/** `text` as one word of a POSIX shell. */
function quoted(text: string): string {
  return `'${text.replaceAll("'", "'\\''")}'`;
}

/**
 * The run's helper settings for the helper commands in `commands`, which `file` holds
 * with the environment `env`.
 */
export function ownerHelpers(
  keys: readonly string[],
  commands: Record<string, string>,
  env: NodeJS.ProcessEnv,
  file: string,
): OwnerHelpers {
  const exports = Object.entries(env)
    // A name a shell cannot assign, such as an exported function's, is left out.
    .filter(([name]) => /^[A-Za-z_]\w*$/.test(name))
    .map(([name, value]) => `export ${name}=${quoted(value ?? "")}`);
  const told = toldByCli.map((name) => `${name}="$${name}"`).join(" ");
  const settings: Record<string, string> = {};
  const cases: string[] = [];
  for (const key of keys) {
    const command = commands[key] ?? "";
    settings[key] =
      command === "" ? "" : `exec /bin/env -i ${told} /bin/sh ${file} ${key}`;
    if (command !== "") {
      cases.push(`${key}) eval ${quoted(command)} ;;`);
    }
  }
  const script = [...exports, "case $1 in", ...cases, "esac", ""].join("\n");
  return { settings, script };
}
