// The test provider `scripted`: it runs a role without any AI CLI. It acts on the
// one `nibfin-script` block in the Issue body, or on the role's default result, and
// hands the stage that result as its structured result, which the role's usual check
// judges.
import { lstat, mkdir, realpath, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  AgentError,
  childEnvironment,
  type RunUsage,
  usageLimitError,
} from "../agent/index.ts";
import { isRecord, type JsonRecord } from "../agent/json.ts";
import type { CommandRunner } from "../agent/commands.ts";
import { readIssueText } from "../github/index.ts";
import type { StageJob } from "./agent.ts";
import { scriptedWriterFile } from "./deliver-roles.ts";
import { StageError } from "./errors.ts";
import { gitFailed } from "./git.ts";
import type { StageRole } from "./prompt.ts";
import { fencedBlocks } from "./result.ts";

/** The info string of the script block's opening fence. */
export const scriptInfo = "nibfin-script";

/** The name usage-limit messages give the scripted agent. */
export const scriptedAgentName = "Scripted agent";

/** The roles a script may name, by `StageRole.name`. */
export const scriptedRoles = [
  "scope-investigation",
  "scope-plan",
  "shape-author",
  "shape-validator",
  "shape-choice",
  "deliver-writer",
  "deliver-acceptor",
  "pr-review",
  "repair",
] as const;

/** The longest `delay` a script may set, in seconds. */
export const maxDelaySeconds = 3600;

const failCodes = ["AGENT_RUN_FAILED", "AGENT_USAGE_LIMIT"] as const;

/** A reset time as Nibfin displays one: ISO 8601 in UTC, to the second. */
const resetPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

/** What a script sets for one role. */
export interface RoleScript {
  /** Seconds the run waits before it finishes. */
  delay: number;
  /** The role's result as written. */
  result?: JsonRecord;
  fail?: { code: (typeof failCodes)[number]; reset?: string };
  /** Only for `deliver-writer`: repository-relative path and UTF-8 content. */
  files?: ReadonlyArray<readonly [string, string]>;
}

function invalid(reason: string): StageError {
  const message = `The ${scriptInfo} block is invalid: ${reason}`;
  return new StageError("STAGE_INPUT_INVALID", message);
}

function onlyKeys(value: JsonRecord, allowed: readonly string[], where: string): void {
  const unknown = Object.keys(value).find((key) => !allowed.includes(key));
  if (unknown !== undefined) {
    throw invalid(`${where} has the unknown field ${JSON.stringify(unknown)}`);
  }
}

function isValidReset(value: string): boolean {
  if (!resetPattern.test(value)) {
    return false;
  }
  // A time like month 13 or hour 25 gives an invalid Date, and `toISOString` throws.
  const time = new Date(value);
  return (
    !Number.isNaN(time.getTime()) &&
    time.toISOString().replace(/\.000Z$/, "Z") === value
  );
}

function readFail(value: unknown, where: string): RoleScript["fail"] {
  if (!isRecord(value)) {
    throw invalid(`${where}.fail must be an object`);
  }
  onlyKeys(value, ["code", "reset"], `${where}.fail`);
  const code = failCodes.find((candidate) => candidate === value.code);
  if (code === undefined) {
    throw invalid(`${where}.fail.code must be one of ${failCodes.join(", ")}`);
  }
  if (value.reset === undefined) {
    return { code };
  }
  if (code !== "AGENT_USAGE_LIMIT") {
    throw invalid(`${where}.fail.reset is only valid with AGENT_USAGE_LIMIT`);
  }
  if (typeof value.reset !== "string" || !isValidReset(value.reset)) {
    throw invalid(`${where}.fail.reset must be a UTC time like 2026-01-02T03:04:05Z`);
  }
  return { code, reset: value.reset };
}

/**
 * A repository-relative path: segments separated by `/`, none empty, `.` or `..`,
 * none holding a NUL character, and not inside a `.git` directory.
 */
function isSafePath(path: string): boolean {
  const segments = path.split("/");
  return segments.every(
    (segment) =>
      segment !== "" &&
      segment !== "." &&
      segment !== ".." &&
      segment !== ".git" &&
      !segment.includes("\0"),
  );
}

function readFiles(value: unknown, where: string): RoleScript["files"] {
  if (!isRecord(value)) {
    throw invalid(`${where}.files must be an object of paths and contents`);
  }
  const files = Object.entries(value);
  for (const [path, content] of files) {
    if (!isSafePath(path)) {
      const name = JSON.stringify(path);
      throw invalid(`${where}.files has the path ${name} outside the workspace`);
    }
    if (typeof content !== "string") {
      throw invalid(`${where}.files[${JSON.stringify(path)}] must be a string`);
    }
    const nested = files.find(([other]) => other.startsWith(`${path}/`));
    if (nested !== undefined) {
      throw invalid(`${where}.files has both ${path} and ${nested[0]}`);
    }
  }
  return files as Array<[string, string]>;
}

function readRoleScript(role: string, value: unknown): RoleScript {
  const where = JSON.stringify(role);
  if (!isRecord(value)) {
    throw invalid(`${where} must be an object`);
  }
  const writerFields = role === "deliver-writer" ? ["files"] : [];
  const fields = ["delay", "result", "fail", ...writerFields];
  onlyKeys(value, fields, where);
  const delay = value.delay ?? 0;
  const seconds = delay as number;
  if (!Number.isInteger(delay) || seconds < 0 || seconds > maxDelaySeconds) {
    const range = `from 0 to ${maxDelaySeconds}`;
    throw invalid(`${where}.delay must be a whole number of seconds ${range}`);
  }
  if (value.result !== undefined && value.fail !== undefined) {
    throw invalid(`${where} sets both result and fail`);
  }
  if (value.result !== undefined && !isRecord(value.result)) {
    throw invalid(`${where}.result must be an object`);
  }
  return {
    delay: delay as number,
    ...(value.result === undefined ? {} : { result: value.result }),
    ...(value.fail === undefined ? {} : { fail: readFail(value.fail, where) }),
    ...(value.files === undefined ? {} : { files: readFiles(value.files, where) }),
  };
}

/**
 * The script in an Issue body: each role it names with what it sets, or `undefined`
 * when the body has no `nibfin-script` block. The whole script is checked before a
 * role acts on it; anything invalid is `STAGE_INPUT_INVALID`.
 */
export function parseScript(body: string): Map<string, RoleScript> | undefined {
  const blocks = fencedBlocks(body, scriptInfo);
  if (blocks.length === 0) {
    return undefined;
  }
  if (blocks.length > 1) {
    const count = `${blocks.length} ${scriptInfo} blocks`;
    throw invalid(`the Issue body has ${count}; it may have one`);
  }
  let value: unknown;
  try {
    value = JSON.parse(blocks[0]);
  } catch {
    throw invalid("it is not JSON");
  }
  if (!isRecord(value)) {
    throw invalid("it must be a JSON object keyed by role name");
  }
  const script = new Map<string, RoleScript>();
  for (const [role, entry] of Object.entries(value)) {
    if (!scriptedRoles.some((name) => name === role)) {
      const known = scriptedRoles.join(", ");
      throw invalid(`${JSON.stringify(role)} is not a role (${known})`);
    }
    script.set(role, readRoleScript(role, entry));
  }
  return script;
}

async function existing(path: string) {
  try {
    return await lstat(path);
  } catch {
    return undefined;
  }
}

/**
 * Checks every path before any is written: from the workspace's real path, no
 * component that exists is a symlink, every existing parent is a directory and an
 * existing file is a regular file. Writes then follow only real directories under
 * the workspace's real path, so they cannot leave it.
 */
async function checkWritable(root: string, paths: readonly string[]): Promise<void> {
  for (const path of paths) {
    const segments = path.split("/");
    for (let index = 1; index <= segments.length; index += 1) {
      const stats = await existing(join(root, ...segments.slice(0, index)));
      if (stats === undefined) {
        break;
      }
      const last = index === segments.length;
      // lstat does not follow a symlink, so a symlink is neither of the two.
      const wanted = last ? stats.isFile() : stats.isDirectory();
      if (!wanted) {
        const what = JSON.stringify(segments.slice(0, index).join("/"));
        const plain = last ? "a plain file" : "a plain directory";
        throw invalid(`${what} in ${JSON.stringify(path)} is not ${plain}`);
      }
    }
  }
}

async function git(
  commands: CommandRunner,
  workspace: string,
  args: readonly string[],
) {
  // Local Git only, with the allowlisted environment: no token, no remote.
  const { status, stdout, stderr } = await commands.captured({
    command: { command: "git", args: [] },
    args,
    cwd: workspace,
    env: childEnvironment(process.env, {}),
  });
  return { exitCode: status.exitCode, stdout, stderr };
}

async function gitOk(
  commands: CommandRunner,
  workspace: string,
  args: readonly string[],
): Promise<void> {
  const output = await git(commands, workspace, args);
  if (output.exitCode !== 0) {
    throw gitFailed(args, output);
  }
}

/**
 * The scripted Writer's change: writes `files` (by default one fixed file naming the
 * Issue), stages them and commits only when something is staged, as a Writer commits
 * its own work. Core's pusher pushes it as usual.
 */
async function writeChange(job: StageJob, files: RoleScript["files"]): Promise<void> {
  const { workspace, issue } = job.context;
  const { commands } = job.deps;
  const changes = files ?? [
    [scriptedWriterFile(issue), `Scripted change for Issue #${issue}.\n`] as const,
  ];
  if (changes.length === 0) {
    return;
  }
  const root = await realpath(workspace);
  const paths = changes.map(([path]) => path);
  await checkWritable(root, paths);
  for (const [path, content] of changes) {
    const target = join(root, ...path.split("/"));
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content);
  }
  await gitOk(commands, workspace, ["add", "--", ...paths]);
  const diff = ["diff", "--cached", "--quiet"];
  const staged = await git(commands, workspace, diff);
  if (staged.exitCode === 0) {
    return;
  }
  const message = "Apply the scripted change";
  await gitOk(commands, workspace, ["commit", "--quiet", "-m", message]);
}

function failure(fail: NonNullable<RoleScript["fail"]>): AgentError {
  const status = { exitCode: 1, signal: null };
  if (fail.code === "AGENT_USAGE_LIMIT") {
    return usageLimitError(scriptedAgentName, status, { reset: fail.reset });
  }
  const message = `${scriptedAgentName} failed with exit code 1, as its script says`;
  return new AgentError("AGENT_RUN_FAILED", message, { exitCode: 1 });
}

/** One scripted role run: the Job, the role and the result it returns by default. */
export interface ScriptedRun {
  job: StageJob;
  role: StageRole;
  /** The role's result when the script sets none, built from the stage's facts. */
  defaults: JsonRecord;
  /** The stage asks the run to continue, as it resumes a CLI session for a retry. */
  resumed: boolean;
}

/** What a scripted run returns, as a CLI run does. */
export interface ScriptedOutput {
  /** The result as JSON text. */
  finalMessage: string;
  structured: JsonRecord;
  /** The session a retry continues; a scripted run has only this one. */
  session: string;
  /** No AI runs, so every count is zero. */
  usage: RunUsage;
}

/** What a scripted run, returned or failed, records as used. */
export const scriptedUsage: RunUsage = {
  models: [
    { model: "scripted", uncachedInput: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
  ],
  partial: false,
};

/** The session id every scripted run reports. */
export const scriptedSession = "scripted";

/**
 * Runs `role` without an AI: reads the Issue body fresh, takes the role's entry of its
 * script (or none), waits the entry's `delay`, fails as `fail` says, lets the Writer
 * write and commit its files, and returns the scripted result or `defaults` as its
 * structured result. A `pr-review` result without `reviewedHead` gets the default's
 * pinned head; every other result is passed as written, so the role's check judges
 * it. A continued run (`resumed`) returns the same result again without waiting,
 * failing or writing, so the stage's retry takes the same path as for a CLI.
 */
export async function runScripted(run: ScriptedRun): Promise<ScriptedOutput> {
  const { job, role, defaults, resumed } = run;
  const { context, deps } = job;
  const issue = { ...context.repo, number: context.issue };
  const { body } = await readIssueText(job.client, issue);
  const entry = parseScript(body)?.get(role.name);
  const source = entry === undefined ? "default" : "scripted";
  const how = resumed ? `${source}, continued` : source;
  deps.log(`${scriptedAgentName}: ${role.title} (${how})`);
  if (!resumed) {
    if (entry !== undefined && entry.delay > 0) {
      await deps.sleep(entry.delay * 1000);
    }
    if (entry?.fail !== undefined) {
      throw failure(entry.fail);
    }
    if (role.name === "deliver-writer") {
      await writeChange(job, entry?.files);
    }
  }
  let result = entry?.result ?? defaults;
  if (role.name === "pr-review" && !("reviewedHead" in result)) {
    result = { ...result, reviewedHead: defaults.reviewedHead };
  }
  const finalMessage = JSON.stringify(result);
  const session = scriptedSession;
  return { finalMessage, structured: result, session, usage: scriptedUsage };
}
