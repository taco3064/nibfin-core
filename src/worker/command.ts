// What the Worker, a host and the files between nibfin-host and the host's runner
// accept of a host command: the four fixed commands the host's owner may send from MCP
// (Proposal R14.15), what a `hello` says of the runner, when a command started and what
// a result may be. Both
// sides check with these, so neither passes on what the other refuses.

const commandNames = [
  "upgrade",
  "jobs",
  "remove_provider",
  "serve_installation",
] as const;

export type CommandName = (typeof commandNames)[number];

/** A preview, or the change itself. Which changes are previewed first is the caller's. */
export type CommandMode = "plan" | "apply";

/** The job count, the provider or the installation id; `null` for `upgrade`. */
export type CommandValue = number | string | null;

export interface Command {
  command: CommandName;
  value: CommandValue;
  mode: CommandMode;
}

const providerPattern = /^[a-z][a-z0-9-]{0,31}$/;
const maxJobs = 64;
const versionPattern = /^[0-9A-Za-z][0-9A-Za-z.+_-]{0,63}$/;

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function isCommandId(value: unknown): value is string {
  return typeof value === "string" && uuidPattern.test(value);
}

const isInteger = (value: unknown, max: number) =>
  Number.isSafeInteger(value) && (value as number) >= 1 && (value as number) <= max;

const values: Record<CommandName, (value: unknown) => boolean> = {
  upgrade: (value) => value === null,
  jobs: (value) => value === "auto" || isInteger(value, maxJobs),
  remove_provider: (value) =>
    typeof value === "string" && providerPattern.test(value),
  serve_installation: (value) => isInteger(value, Number.MAX_SAFE_INTEGER),
};

/** The command these three make, or undefined when they make none. */
export function commandOf(
  command: unknown,
  value: unknown,
  mode: unknown,
): Command | undefined {
  const name = commandNames.find((known) => known === command);
  return name !== undefined && (mode === "plan" || mode === "apply") &&
    values[name](value)
    ? { command: name, value: value as CommandValue, mode }
    : undefined;
}

/** What is said of a host's runner. */
export interface Runner {
  version: string;
  /** The runner writes a start file when it starts a command. */
  starts?: true;
}

/** The runner `value` declares, `null` for none, or undefined when it is not valid. */
export function runnerOf(value: unknown): Runner | null | undefined {
  if (value === undefined) {
    return null;
  }
  const { version, starts } = (value ?? {}) as { version?: unknown; starts?: unknown };
  if (typeof version !== "string" || !versionPattern.test(version)) {
    return undefined;
  }
  // Any other value of `starts` only counts as not declared.
  return starts === true ? { version, starts } : { version };
}

const startTimePattern =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;

/** The time a runner started a command, in epoch milliseconds, or undefined. */
export function startTimeOf(value: unknown): number | undefined {
  if (typeof value !== "string" || !startTimePattern.test(value)) {
    return undefined;
  }
  const time = Date.parse(value);
  return Number.isNaN(time) ? undefined : time;
}

/** The largest result, as JSON text. */
export const maxResultBytes = 64 * 1024;

export type CommandResult = Record<string, unknown> & { state: string };

/** `value` as a command's result: a JSON object with a string `state`, small enough. */
export function commandResultOf(value: unknown): CommandResult | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) &&
    typeof (value as { state?: unknown }).state === "string" &&
    new TextEncoder().encode(JSON.stringify(value)).length <= maxResultBytes
    ? (value as CommandResult)
    : undefined;
}
