import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import {
  AgentError,
  type CliProvider,
  loginCommand,
  providerSpecs,
  runAgent,
} from "../agent/index.ts";
import type { JsonRecord } from "../agent/json.ts";
import {
  type NibfinConfig,
  prepareTools,
  type RoleName,
  readNibfinConfig,
  resolveRoleSkill,
} from "../config/index.ts";
import {
  type ActingClient,
  findMarkedComment,
  freshReads,
  type IssueRef,
  upsertMarkedComment,
} from "../github/index.ts";
import type { JobContext } from "./context.ts";
import { StageError } from "./errors.ts";
import { checkHostMemory, readMeminfo } from "./host-memory.ts";
import { composePrompt, type PromptSection, type StageRole } from "./prompt.ts";
import { ResultCheckError, resultSchema } from "./result.ts";
import { runScripted } from "./scripted.ts";
import {
  addedIgnored,
  readDirectories,
  readWorkspaceState,
  removeAddedIgnored,
  requireClean,
  requireSame,
  type WorkspaceState,
} from "./workspace.ts";

/** The Issue comment that asks for a new agent login. */
export const loginCommentKey = "agent-login";

/** What the stages call out to; tests replace each with a fake. */
export interface StageDeps {
  runAgent: typeof runAgent;
  readNibfinConfig: typeof readNibfinConfig;
  resolveRoleSkill: typeof resolveRoleSkill;
  prepareTools: (
    tools: NibfinConfig["tools"],
    options: { workspace: string; cacheDir: string },
  ) => Promise<string[]>;
  /** The host's `/proc/meminfo` text, for the memory check before the first run. */
  readMeminfo: () => Promise<string>;
  /** One line of the Job log. */
  log: (line: string) => void;
  /** Runs a role for the test provider `scripted`, in place of `runAgent`. */
  runScripted: typeof runScripted;
  /** Waits `ms` milliseconds; a script's `delay` uses it. */
  sleep: (ms: number) => Promise<unknown>;
}

export const defaultStageDeps: StageDeps = {
  runAgent,
  readNibfinConfig,
  resolveRoleSkill,
  prepareTools,
  readMeminfo,
  log: (line) => process.stdout.write(`${line}\n`),
  runScripted,
  sleep: setTimeout,
};

/**
 * One Job: its context, client, `.nibfin.json`, tool `PATH` entries and the extra
 * variables for the agent CLI's run.
 */
export interface StageJob {
  readonly context: JobContext;
  readonly client: ActingClient;
  readonly deps: StageDeps;
  readonly config: NibfinConfig;
  /** Each skill the stage's roles follow, resolved from the base checkout. */
  readonly skills: ReadonlyMap<RoleName, string>;
  readonly pathEntries: readonly string[];
  /** `PLAYWRIGHT_BROWSERS_PATH` in the tool cache, so browser downloads persist. */
  readonly environment: Readonly<Record<string, string>>;
  /** Whether a successful run has already settled the login comment. */
  loginSettled: boolean;
}

export function issueOf(context: Pick<JobContext, "repo" | "issue">): IssueRef {
  return { ...context.repo, number: context.issue };
}

/**
 * Right before a stage's first agent run, while the workspace still holds the base
 * checkout: checks the host's available memory (`STAGE_HOST_MEMORY_LOW`), reads
 * `.nibfin.json` (a `ConfigError` rejects the Job as is), resolves the text of each
 * of `skills` from that same checkout, and installs the tools once for the Job. A
 * branch or PR head checked out later never supplies a role's instructions.
 * Playwright's browser downloads go to `ms-playwright` in the tool cache.
 */
export async function prepareStageJob(
  context: JobContext,
  client: ActingClient,
  deps: StageDeps,
  skills: readonly RoleName[],
): Promise<StageJob> {
  await checkHostMemory(context.memoryRequired, deps.readMeminfo);
  const config = await deps.readNibfinConfig(context.workspace);
  const resolved = new Map<RoleName, string>();
  for (const skill of new Set(skills)) {
    const options = { workspace: context.workspace };
    resolved.set(skill, await deps.resolveRoleSkill(skill, config, options));
  }
  const pathEntries = await deps.prepareTools(config.tools, {
    workspace: context.workspace,
    cacheDir: context.toolCache,
  });
  const environment = {
    PLAYWRIGHT_BROWSERS_PATH: join(context.toolCache, "ms-playwright"),
  };
  return {
    context,
    client,
    deps,
    config,
    skills: resolved,
    pathEntries,
    environment,
    loginSettled: false,
  };
}

function loginBody(provider: CliProvider): string {
  const name = providerSpecs[provider].displayName;
  return [
    `Nibfin could not run the agent: the ${name} login is missing or expired.`,
    "",
    `Run \`${loginCommand(provider)}\` on the runner host, then run the stage again.`,
  ].join("\n");
}

const loginResolvedBody = "Resolved: the agent login works again.";

async function settleLoginComment(job: StageJob): Promise<void> {
  if (job.loginSettled) {
    return;
  }
  const issue = issueOf(job.context);
  if (await findMarkedComment(job.client, issue, loginCommentKey)) {
    await upsertMarkedComment(job.client, issue, loginCommentKey, loginResolvedBody);
  }
  job.loginSettled = true;
}

/** What one agent run of a role returned. */
interface RunOutput {
  finalMessage: string;
  structured: unknown;
  session: string | undefined;
}

/** One agent run of a role: a first run, or the resume of its session. */
interface RunTurn {
  prompt: string;
  schema: JsonRecord;
  resume: string | undefined;
  beforeStart: (() => Promise<void>) | undefined;
}

/**
 * The CLI run of a role; a missing login is reported on the Issue before it rethrows.
 * The model is the Runner's own, else the one `.nibfin.json` names for this provider
 * and the role's kind of work; with neither, `runAgent` applies the provider's default.
 * A resumed session gets the same model, because both sources are fixed for the Job.
 */
async function runCli(
  job: StageJob,
  provider: CliProvider,
  role: StageRole,
  turn: RunTurn,
): Promise<RunOutput> {
  const { context } = job;
  const { beforeStart, resume } = turn;
  const model = context.model ?? job.config.models[provider]?.[role.work];
  try {
    const { finalMessage, structured, session } = await job.deps.runAgent({
      provider,
      workspace: context.workspace,
      prompt: turn.prompt,
      schema: turn.schema,
      home: context.agentHome,
      ...(model === undefined ? {} : { model }),
      pathEntries: job.pathEntries,
      environment: job.environment,
      ...(beforeStart === undefined ? {} : { beforeStart }),
      ...(resume === undefined ? {} : { resume }),
    });
    return { finalMessage, structured, session };
  } catch (error) {
    if (error instanceof AgentError && error.code === "AGENT_LOGIN_REQUIRED") {
      freshReads(job.client);
      const body = loginBody(provider);
      await upsertMarkedComment(job.client, issueOf(context), loginCommentKey, body);
    }
    throw error;
  }
}

/** A role's check of its result value; it throws `ResultCheckError` when invalid. */
export type ResultCheck<T> = (value: unknown) => T;

/** How a stage runs a role beyond its role, sections and check. */
export interface StageRunOptions {
  /**
   * Runs after the first result fails its check and before the session is resumed.
   * When it throws, no retry runs and its error propagates.
   */
  beforeRetry?: () => Promise<void>;
}

const noStructuredResult = "the CLI returned no structured result";

type Judgment<T> = { ok: true; value: T } | { ok: false; reason: string };

/** The checked result of a run, or why it is missing or invalid. */
function judge<T>(check: ResultCheck<T>, output: RunOutput): Judgment<T> {
  if (output.structured === undefined) {
    return { ok: false, reason: noStructuredResult };
  }
  try {
    return { ok: true, value: check(output.structured) };
  } catch (error) {
    if (error instanceof ResultCheckError) {
      return { ok: false, reason: error.reason };
    }
    throw error;
  }
}

/** The one follow-up Core sends the same session when its result is invalid. */
export function retryPrompt(role: StageRole, reason: string): string {
  return [
    `Your result for the role ${role.title} is invalid: ${reason}.`,
    "",
    "Return a valid result for the same role now, through the structured output the " +
      "CLI provides, as the Result format section of the first message describes. " +
      "Do no other work and change no files.",
  ].join("\n");
}

/** `STAGE_RESULT_INVALID` with its reasons, the final message and the value. */
function resultInvalid(lines: readonly string[], output: RunOutput): StageError {
  const parts = [...lines, `Final message:\n${output.finalMessage}`];
  if (output.structured !== undefined) {
    parts.push(`Structured result:\n${JSON.stringify(output.structured, null, 2)}`);
  }
  return new StageError("STAGE_RESULT_INVALID", parts.join("\n"));
}

/** The workspace as a read-only role found it. */
interface WorkspaceRecord {
  state: WorkspaceState;
  directories: ReadonlySet<string>;
}

/**
 * After a read-only role's run: removes the ignored paths the run added, logs their
 * number, and fails unless the workspace then matches `record`.
 */
async function restoreWorkspace(
  job: StageJob,
  role: StageRole,
  record: WorkspaceRecord,
): Promise<void> {
  const { workspace } = job.context;
  const { state, directories } = record;
  let after = await readWorkspaceState(workspace);
  if (addedIgnored(state, after).length > 0) {
    const count = await removeAddedIgnored(workspace, state, directories, after);
    if (count > 0) {
      job.deps.log(`${role.title}: removed ${count} ignored paths the run added`);
    }
    after = await readWorkspaceState(workspace);
  }
  requireSame(state, after, role.title);
}

/**
 * Runs `role` with the role's skill text and `sections`, and returns its result as
 * `check` reads it from the CLI's structured output. A missing or invalid result
 * goes back to the same session once (after `beforeRetry`), asking only for a valid
 * result; a second invalid one, or a run without a session id to resume, is
 * `STAGE_RESULT_INVALID` with the reasons and the last final message.
 *
 * A read-only role must start in a workspace without changes. Right before the agent
 * first starts, `HEAD`, the entries (ignored files included) and the directories are
 * recorded. After each run, the ignored paths the run added and the directories it
 * created for them are removed, and `HEAD` and the entries must then match the
 * record; this happens before the run's result is checked, so a changed workspace
 * stops the role before any retry.
 * A missing login is reported on the Issue before the error is rethrown.
 *
 * With the test provider `scripted` no CLI, rulesync or login check runs: the
 * scripted run acts on the Issue's script, or returns `defaults`, the role's result
 * the call site builds from the facts it holds. Everything around the run is the same.
 */
export async function runStageAgent<T>(
  job: StageJob,
  role: StageRole,
  sections: readonly PromptSection[],
  defaults: JsonRecord,
  check: ResultCheck<T>,
  options: StageRunOptions = {},
): Promise<T> {
  const { context, deps } = job;
  const skill = job.skills.get(role.skill);
  if (skill === undefined) {
    const message = `The ${role.skill} skill was not resolved for ${role.title}`;
    throw new StageError("STAGE_INPUT_INVALID", message);
  }
  const schema = resultSchema(role.result);
  // For a CLI, recorded after rulesync generated its files, right before it starts.
  let record: WorkspaceRecord | undefined;
  const recordWorkspace = async () => {
    const state = await readWorkspaceState(context.workspace);
    record = { state, directories: await readDirectories(context.workspace) };
    requireClean(state, role.title);
  };
  const run = async (turn: RunTurn): Promise<RunOutput> => {
    // GitHub may change while the agent runs; reads before and after it go to GitHub.
    freshReads(job.client);
    let output: RunOutput;
    try {
      if (context.provider === "scripted") {
        await turn.beforeStart?.();
        const resumed = turn.resume !== undefined;
        output = await deps.runScripted({ job, role, defaults, resumed });
      } else {
        output = await runCli(job, context.provider, role, turn);
      }
    } catch (error) {
      freshReads(job.client);
      throw error;
    }
    freshReads(job.client);
    await settleLoginComment(job);
    if (role.readOnly) {
      if (record === undefined) {
        const message = `The workspace was not recorded before ${role.title} started`;
        throw new StageError("STAGE_WORKSPACE_MODIFIED", message);
      }
      await restoreWorkspace(job, role, record);
    }
    return output;
  };
  const first = await run({
    prompt: composePrompt({ skill, role, sections }),
    schema,
    resume: undefined,
    beforeStart: role.readOnly ? recordWorkspace : undefined,
  });
  const firstCheck = judge(check, first);
  if (firstCheck.ok) {
    return firstCheck.value;
  }
  const invalid = `The agent result is invalid: ${firstCheck.reason}.`;
  deps.log(`${role.title}: ${invalid}`);
  if (first.session === undefined) {
    const why =
      "The CLI reported no session id, so Core could not ask the same session for a " +
      "valid result.";
    throw resultInvalid([invalid, why], first);
  }
  await options.beforeRetry?.();
  deps.log(`${role.title}: asking the same session once for a valid result`);
  const second = await run({
    prompt: retryPrompt(role, firstCheck.reason),
    schema,
    resume: first.session,
    beforeStart: undefined,
  });
  const secondCheck = judge(check, second);
  if (secondCheck.ok) {
    return secondCheck.value;
  }
  const still =
    "Asked once in the same session for a valid result, it is still invalid: " +
    `${secondCheck.reason}.`;
  throw resultInvalid([invalid, still], second);
}
