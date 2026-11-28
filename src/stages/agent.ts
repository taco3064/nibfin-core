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
import { runScripted } from "./scripted.ts";
import {
  readWorkspaceState,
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

/** The CLI run of a role; a missing login is reported on the Issue before it rethrows. */
async function runCli(
  job: StageJob,
  provider: CliProvider,
  prompt: string,
  beforeStart: (() => Promise<void>) | undefined,
): Promise<string> {
  const { context } = job;
  try {
    const { finalMessage } = await job.deps.runAgent({
      provider,
      workspace: context.workspace,
      prompt,
      home: context.agentHome,
      ...(context.model === undefined ? {} : { model: context.model }),
      pathEntries: job.pathEntries,
      environment: job.environment,
      ...(beforeStart === undefined ? {} : { beforeStart }),
    });
    return finalMessage;
  } catch (error) {
    if (error instanceof AgentError && error.code === "AGENT_LOGIN_REQUIRED") {
      freshReads(job.client);
      const body = loginBody(provider);
      await upsertMarkedComment(job.client, issueOf(context), loginCommentKey, body);
    }
    throw error;
  }
}

/**
 * Runs `role` once with the role's skill text and `sections`, and returns the agent's
 * final message. A read-only role must start in a workspace without changes and leave
 * it exactly as recorded right before the agent started (same `HEAD`, same entries,
 * ignored files included).
 * A missing login is reported on the Issue before the error is rethrown.
 *
 * With the test provider `scripted` no CLI, rulesync or login check runs: the
 * scripted run acts on the Issue's script, or returns `defaults`, the role's result
 * the call site builds from the facts it holds. Everything around the run is the same.
 */
export async function runStageAgent(
  job: StageJob,
  role: StageRole,
  sections: readonly PromptSection[],
  defaults: JsonRecord,
): Promise<string> {
  const { context, deps } = job;
  const skill = job.skills.get(role.skill);
  if (skill === undefined) {
    const message = `The ${role.skill} skill was not resolved for ${role.title}`;
    throw new StageError("STAGE_INPUT_INVALID", message);
  }
  const prompt = composePrompt({ skill, role, sections });
  // GitHub may change while the agent runs; reads before and after it go to GitHub.
  freshReads(job.client);
  // For a CLI, recorded after rulesync generated its files, right before it starts.
  let before: WorkspaceState | undefined;
  const recordWorkspace = async () => {
    before = await readWorkspaceState(context.workspace);
    requireClean(before, role.title);
  };
  const beforeStart = role.readOnly ? recordWorkspace : undefined;
  const { provider } = context;
  let finalMessage: string;
  try {
    if (provider === "scripted") {
      await beforeStart?.();
      finalMessage = await deps.runScripted({ job, role, defaults });
    } else {
      finalMessage = await runCli(job, provider, prompt, beforeStart);
    }
  } catch (error) {
    freshReads(job.client);
    throw error;
  }
  freshReads(job.client);
  await settleLoginComment(job);
  if (role.readOnly) {
    if (before === undefined) {
      const message = `The workspace was not recorded before ${role.title} started`;
      throw new StageError("STAGE_WORKSPACE_MODIFIED", message);
    }
    requireSame(before, await readWorkspaceState(context.workspace), role.title);
  }
  return finalMessage;
}
