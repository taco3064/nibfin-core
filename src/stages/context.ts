import { statSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { jobProviders, type Provider, providers } from "../agent/index.ts";
import type { Repo } from "../github/index.ts";
import { StageError } from "./errors.ts";
import { parseMemory } from "./host-memory.ts";
import type { WorkerRoute } from "./job-route.ts";
import type { TokenSource } from "./job-token.ts";

/** The fix reasons of a Deliver run. */
export const fixReasons = ["ci-failure", "review", "cd-failure", "conflict"] as const;
export type FixReason = (typeof fixReasons)[number];

/** What one Job runs on; supplied by the caller (#674). */
export interface JobContext {
  repo: Repo;
  issue: number;
  /** From nibfin-host's settings, never from Issue text or the repository. */
  provider: Provider;
  model?: string;
  /** The job's first token, which `tokens` masks too; never given to an agent. */
  token: string;
  /** The agent CLI's config home on the login volume. */
  agentHome: string;
  /** A checkout of the base branch, made without persisted credentials. */
  workspace: string;
  /** Holds the `.nibfin/settings.json` tools; outside the workspace. */
  toolCache: string;
  /** Why a Deliver run is a fix run; only with `--stage deliver`. */
  reason?: FixReason;
  /**
   * The Proposal of the project the repository belongs to, which is the Job's product
   * authority: the file nibfin-host wrote (`NIBFIN_PROPOSAL_FILE`) and its version
   * (`NIBFIN_PROPOSAL_VERSION`). Absent outside a project.
   */
  proposal?: { file: string; version: number };
  /** Where the stage writes its next action, from `NIBFIN_NEXT_FILE`. */
  nextFile?: string;
  /** Bytes the host must have available before the first agent run. */
  memoryRequired?: number;
  /** The job nibfin-host started (`NIBFIN_JOB`), set by `attachJobRoute`. */
  route: WorkerRoute;
  /**
   * The job's renewing token, which the client and Git remote calls use, and the
   * masking of every token held; set once connected.
   */
  tokens: TokenSource;
}

/** The options `nibfin run` takes, each as `--<name> <value>`. */
export const jobOptions = [
  "stage",
  "repo",
  "issue",
  "provider",
  "model",
  "reason",
] as const;
type JobOption = (typeof jobOptions)[number];
type JobOptions = Partial<Record<JobOption, string>>;

function invalid(field: string, reason: string): StageError {
  return new StageError("STAGE_INPUT_INVALID", `${field} ${reason}`);
}

/** Parses `--<name> <value>` pairs; anything else is invalid input. */
export function parseJobOptions(args: readonly string[]): JobOptions {
  const options: JobOptions = {};
  for (let index = 0; index < args.length; index += 2) {
    const flag = args[index];
    const name = jobOptions.find((option) => flag === `--${option}`);
    if (name === undefined) {
      throw invalid(JSON.stringify(flag), "is not a known option");
    }
    const value = args[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw invalid(flag, "needs a value");
    }
    if (Object.hasOwn(options, name)) {
      throw invalid(flag, "is given more than once");
    }
    options[name] = value;
  }
  return options;
}

const repoPattern = /^([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)$/;
const numberPattern = /^[1-9]\d*$/;

export function required(value: string | undefined, field: string): string {
  if (value === undefined || value.trim() === "") {
    throw invalid(field, "is missing");
  }
  return value;
}

export function positiveInteger(value: string | undefined, field: string): number {
  const text = required(value, field);
  const number = Number(text);
  if (!numberPattern.test(text) || !Number.isSafeInteger(number)) {
    throw invalid(field, "must be a positive integer");
  }
  return number;
}

function absolutePath(value: string | undefined, field: string): string {
  const path = required(value, field);
  if (!isAbsolute(path)) {
    throw invalid(field, "must be an absolute path");
  }
  return path;
}

export function readRepo(value: string | undefined, field: string): Repo {
  const match = repoPattern.exec(required(value, field));
  if (match === null) {
    throw invalid(field, "must be <owner>/<repo>");
  }
  return { owner: match[1], repo: match[2] };
}

/**
 * A provider the Job accepts. The error names only the providers users are offered;
 * the test provider `scripted` is accepted without being listed.
 */
function readProvider(value: string | undefined): Provider {
  const name = required(value, "--provider");
  const provider = jobProviders.find((candidate) => candidate === name);
  if (provider === undefined) {
    throw invalid("--provider", `must be one of ${providers.join(", ")}`);
  }
  return provider;
}

function readReason(options: JobOptions): FixReason {
  if (options.stage !== "deliver") {
    throw invalid("--reason", "is only valid with --stage deliver");
  }
  const reason = fixReasons.find((candidate) => candidate === options.reason);
  if (reason === undefined) {
    throw invalid("--reason", `must be one of ${fixReasons.join(", ")}`);
  }
  return reason;
}

/** An absolute path that is not in the workspace's checkout. */
function outsidePath(
  value: string | undefined,
  field: string,
  workspace: string,
): string {
  const path = absolutePath(value, field);
  const inside = relative(resolve(workspace), resolve(path));
  if (!inside.startsWith("..") && !isAbsolute(inside)) {
    throw invalid(field, "must be outside NIBFIN_WORKSPACE");
  }
  return path;
}

/** Both Proposal variables or neither; the file is there and not in the checkout. */
function readProposal(env: NodeJS.ProcessEnv, workspace: string) {
  const name = "NIBFIN_PROPOSAL_FILE";
  const file = outsidePath(env.NIBFIN_PROPOSAL_FILE, name, workspace);
  const version = positiveInteger(
    env.NIBFIN_PROPOSAL_VERSION, "NIBFIN_PROPOSAL_VERSION");
  if (statSync(file, { throwIfNoEntry: false })?.isFile() !== true) {
    throw invalid(name, "names no file");
  }
  return { file, version };
}

/** The optional fields; each is checked only when it is set. */
function optionalFields(
  options: JobOptions,
  env: NodeJS.ProcessEnv,
  workspace: string,
): Partial<ContextInput<JobContext>> {
  const fields: Partial<ContextInput<JobContext>> = {};
  if (options.model !== undefined) {
    fields.model = required(options.model, "--model");
  }
  if (options.reason !== undefined) {
    fields.reason = readReason(options);
  }
  if (env.NIBFIN_NEXT_FILE !== undefined) {
    const name = "NIBFIN_NEXT_FILE";
    fields.nextFile = outsidePath(env.NIBFIN_NEXT_FILE, name, workspace);
  }
  if (env.NIBFIN_PROPOSAL_FILE !== undefined ||
    env.NIBFIN_PROPOSAL_VERSION !== undefined) {
    fields.proposal = readProposal(env, workspace);
  }
  if (env.NIBFIN_MEMORY_REQUIRED !== undefined) {
    const bytes = parseMemory(env.NIBFIN_MEMORY_REQUIRED);
    if (bytes === undefined) {
      throw invalid("NIBFIN_MEMORY_REQUIRED", "must be a number with b, k, m or g");
    }
    fields.memoryRequired = bytes;
  }
  return fields;
}

/** A context before its job is attached and connected. */
export type ContextInput<T extends FinishContext> = Omit<T, "route" | "tokens">;

/**
 * The Job context from `nibfin run` options and the environment. A missing or invalid
 * field is `STAGE_INPUT_INVALID` naming the field, never its value.
 */
export function readJobContext(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): ContextInput<JobContext> {
  const options = parseJobOptions(args);
  const context: ContextInput<JobContext> = {
    repo: readRepo(options.repo, "--repo"),
    issue: positiveInteger(options.issue, "--issue"),
    provider: readProvider(options.provider),
    token: required(env.NIBFIN_GITHUB_TOKEN, "NIBFIN_GITHUB_TOKEN"),
    agentHome: absolutePath(env.NIBFIN_AGENT_HOME, "NIBFIN_AGENT_HOME"),
    workspace: absolutePath(env.NIBFIN_WORKSPACE, "NIBFIN_WORKSPACE"),
    toolCache: absolutePath(env.NIBFIN_TOOL_CACHE, "NIBFIN_TOOL_CACHE"),
  };
  return { ...context, ...optionalFields(options, env, context.workspace) };
}

/**
 * The context of a Job that runs no agent (`--stage finish`): no provider, model,
 * login volume, workspace or tool cache.
 */
export type FinishContext = Pick<
  JobContext,
  "repo" | "issue" | "token" | "nextFile" | "route" | "tokens"
>;

/** Whether a context carries what an agent run needs (every stage but finish). */
export function isAgentContext(
  context: ContextInput<JobContext> | ContextInput<FinishContext>,
): context is ContextInput<JobContext> {
  return "workspace" in context;
}

/**
 * The context of `nibfin run --stage finish`: only `--stage`, `--repo` and `--issue`
 * are accepted, and the environment's agent variables are not read. A missing or
 * invalid field is `STAGE_INPUT_INVALID` naming the field, never its value.
 */
export function readFinishContext(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): ContextInput<FinishContext> {
  const options = parseJobOptions(args);
  for (const name of ["provider", "model", "reason"] as const) {
    if (options[name] !== undefined) {
      throw invalid(`--${name}`, "is not valid with --stage finish");
    }
  }
  const context: ContextInput<FinishContext> = {
    repo: readRepo(options.repo, "--repo"),
    issue: positiveInteger(options.issue, "--issue"),
    token: required(env.NIBFIN_GITHUB_TOKEN, "NIBFIN_GITHUB_TOKEN"),
  };
  if (env.NIBFIN_NEXT_FILE !== undefined) {
    context.nextFile = absolutePath(env.NIBFIN_NEXT_FILE, "NIBFIN_NEXT_FILE");
  }
  return context;
}
