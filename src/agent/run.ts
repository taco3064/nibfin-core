import { rm, writeFile } from "node:fs/promises";
import { delimiter } from "node:path";
import { childEnvironment } from "./environment.ts";
import { AgentError } from "./errors.ts";
import { gitPath } from "./git-path.ts";
import { type JsonRecord, parseJsonRecord } from "./json.ts";
import { type LogState, logText, newLogState } from "./log.ts";
import {
  type ByteSink,
  type Command,
  describeExit,
  type ExitStatus,
  type ProcessRequest,
  runQuiet,
  runStreaming,
} from "./process.ts";
import {
  loginCommand,
  type CliProvider,
  providerSpecs,
  type ProviderSpec,
} from "./provider.ts";
import { resolveCommand } from "./resolve-command.ts";
import { generateAgentConfig } from "./rulesync.ts";
import type { StructuredReport, UsageLimitReport } from "./stream.ts";
import type { RunUsage, UsageCollector } from "./usage.ts";

export type AgentExecutables = Record<CliProvider | "rulesync", Command>;

export interface RunAgentOptions {
  provider: CliProvider;
  /** The repository checkout the CLI works in. */
  workspace: string;
  /** Sent on stdin, never as an argument. */
  prompt: string;
  /** The JSON Schema the CLI's structured output must follow. */
  schema: Readonly<JsonRecord>;
  /**
   * The session id a previous run reported, to continue that session. A resumed run
   * keeps the agent config, the prepared home and the environment of the first run:
   * rulesync, `prepareHome` and `beforeStart` do not run again.
   */
  resume?: string;
  /** The usage of the run this one resumes; a cumulative report is reduced by it. */
  previousUsage?: RunUsage;
  /** The CLI's config home on the login volume. */
  home: string;
  model?: string;
  /**
   * Prepended to the inherited `PATH` for the agent CLI's run only, so the agent's
   * tool processes find them. The CLI is first resolved to an absolute command on
   * the unmodified `PATH`; its login-status command and rulesync keep that `PATH`.
   */
  pathEntries?: readonly string[];
  /**
   * Extra variables for the agent CLI's run only, such as `PLAYWRIGHT_BROWSERS_PATH`.
   * They cannot override the inherited variables, the provider's own run variables
   * or its config-home variable; the login-status command and rulesync do not
   * receive them.
   */
  environment?: Readonly<Record<string, string>>;
  /**
   * Called after rulesync has generated the agent config and right before the CLI
   * starts, so a caller can record the workspace the CLI will see. A rejection stops
   * the run before the CLI starts.
   */
  beforeStart?: () => Promise<void>;
  executables?: Partial<AgentExecutables>;
  /**
   * The Job log: `stdout` gets Core's summary of the CLI's event stream (never tool
   * results), `stderr` the CLI's stderr unchanged. The process streams by default.
   */
  output?: { stdout: ByteSink; stderr: ByteSink };
}

export interface AgentResult {
  /** The CLI's exit code; not 0 only for a run that gave up on its structured result. */
  exitCode: number | null;
  /** The CLI's final message; empty when it gave none. */
  finalMessage: string;
  /** The CLI's structured result; `undefined` when it returned none. */
  structured: unknown;
  /** The session id the CLI reported, which `resume` takes. */
  session: string | undefined;
  /** The tokens this run used. */
  usage: RunUsage;
}

export const defaultExecutables: AgentExecutables = {
  claude: { command: providerSpecs.claude.executable, args: [] },
  codex: { command: providerSpecs.codex.executable, args: [] },
  rulesync: { command: "rulesync", args: [] },
};

interface Observation {
  loginSignal: boolean;
  /** The latest usage-limit report; a later `allowed` clears an earlier rejection. */
  usageLimit: UsageLimitReport | undefined;
  result: string | undefined;
  session: string | undefined;
  /** The latest structured-output report. */
  structured: StructuredReport | undefined;
  usage: UsageCollector;
}

function observe(spec: ProviderSpec, observation: Observation, event: JsonRecord) {
  if (spec.isLoginSignal(event)) {
    observation.loginSignal = true;
  }
  observation.usageLimit = spec.usageLimitFromEvent(event) ?? observation.usageLimit;
  observation.result = spec.resultFromEvent(event) ?? observation.result;
  observation.session = spec.sessionFromEvent(event) ?? observation.session;
  observation.structured = spec.structuredFromEvent(event) ?? observation.structured;
  observation.usage.add(event);
}

/**
 * Handles one stdout line of the CLI: observes its event and writes the event's
 * summary to the log. A line that is not a JSON object is the CLI's own output and
 * is written as it is, behind the prefix.
 */
function onStdoutLine(
  spec: ProviderSpec,
  observation: Observation,
  log: { sink: ByteSink; state: LogState },
  line: string,
): void {
  const event = parseJsonRecord(line);
  if (event === undefined) {
    if (line !== "") {
      logText(log.sink, line);
    }
    return;
  }
  observe(spec, observation, event);
  for (const text of spec.logLines(event, log.state)) {
    logText(log.sink, text);
  }
}

/**
 * The CLI gave up on a valid structured output and nothing outranks that: a login
 * signal or a usage-limit rejection seen in the same run still decides the failure.
 */
function structuredExhausted(observation: Observation): boolean {
  return (
    observation.structured?.exhausted === true &&
    !observation.loginSignal &&
    observation.usageLimit?.rejected !== true
  );
}

/**
 * Writes the schema file afresh: whatever is at `path` (an agent may have planted a
 * file or a symlink there, since it can write the Git dir) is removed first, and the
 * file is created exclusively, so Core never writes through a link.
 */
async function writeSchemaFile(path: string, schema: string): Promise<void> {
  try {
    await rm(path, { force: true });
    await writeFile(path, schema, { flag: "wx" });
  } catch (error) {
    const reason = (error as Error).message;
    const message = `Core could not create the result schema file ${path}: ${reason}`;
    throw new AgentError("AGENT_RUN_FAILED", message, { cause: error });
  }
}

async function loginStatusFails(spec: ProviderSpec, base: ProcessRequest) {
  const status = await runQuiet({ ...base, args: spec.loginStatusArgs });
  return status.exitCode === 1;
}

function loginRequired(
  provider: CliProvider,
  status: ExitStatus,
  usage: RunUsage,
): AgentError {
  const name = providerSpecs[provider].displayName;
  const login = loginCommand(provider);
  const exit = describeExit(status);
  const message =
    `${name} login is missing or expired (${exit}). ` +
    `Run on the Nibfin station: ${login}`;
  return new AgentError("AGENT_LOGIN_REQUIRED", message, {
    exitCode: status.exitCode,
    loginCommand: login,
    usage,
  });
}

/**
 * The `AGENT_USAGE_LIMIT` error of agent `name` that ended with `status` at the limit
 * `report` names, with the reset when it is known.
 */
export function usageLimitError(
  name: string,
  status: ExitStatus,
  report: Pick<UsageLimitReport, "type" | "reset">,
  usage?: RunUsage,
): AgentError {
  const limit = report.type === undefined ? "its" : `its ${report.type}`;
  const exit = describeExit(status);
  const { reset } = report;
  const message =
    reset === undefined
      ? `${name} stopped at ${limit} usage limit (${exit}); the CLI did not report ` +
        "when it resets. Remove the pending label after the limit resets to continue."
      : `${name} stopped at ${limit} usage limit (${exit}); it resets at ${reset}. ` +
        "Remove the pending label after that time to continue.";
  return new AgentError("AGENT_USAGE_LIMIT", message, {
    exitCode: status.exitCode,
    ...(reset === undefined ? {} : { usageLimitReset: reset }),
    ...(usage === undefined ? {} : { usage }),
  });
}

async function failure(
  provider: CliProvider,
  status: ExitStatus,
  observation: Observation,
  base: ProcessRequest,
  usage: RunUsage,
): Promise<AgentError> {
  const spec = providerSpecs[provider];
  const name = spec.displayName;
  const exit = describeExit(status);
  if (observation.loginSignal) {
    return loginRequired(provider, status, usage);
  }
  // Known before the login-status command, so that command does not run for it.
  if (observation.usageLimit?.rejected === true) {
    return usageLimitError(name, status, observation.usageLimit, usage);
  }
  if (await loginStatusFails(spec, base)) {
    return loginRequired(provider, status, usage);
  }
  const message = `${name} failed with ${exit}; its output is in the log above`;
  const details = { exitCode: status.exitCode, usage };
  return new AgentError("AGENT_RUN_FAILED", message, details);
}

/**
 * The agent CLI's own process: `environment` below the base variables and, with
 * `pathEntries`, an absolute command (resolved on the unmodified `PATH`) and those
 * entries ahead of the inherited `PATH`.
 */
async function agentRequest(
  base: ProcessRequest,
  pathEntries: readonly string[],
  environment: Readonly<Record<string, string>>,
): Promise<ProcessRequest> {
  const request = { ...base, env: { ...environment, ...base.env } };
  if (pathEntries.length === 0) {
    return request;
  }
  const inherited = base.env.PATH;
  const command = await resolveCommand(base.command, base.cwd, inherited);
  const path = [...pathEntries, inherited].filter((entry) => entry !== undefined);
  return { ...request, command, env: { ...request.env, PATH: path.join(delimiter) } };
}

/**
 * Runs the provider CLI headless in the workspace with the repository's agent
 * config, the CLI's own login and the result schema, and returns its final message,
 * its structured result and its session id. A run that exits 0 without a
 * structured result, or a Claude Code run that gave up on one
 * (`error_max_structured_output_retries`), returns without it; the stage decides.
 */
export async function runAgent(options: RunAgentOptions): Promise<AgentResult> {
  const { provider, workspace, home, resume } = options;
  const spec = providerSpecs[provider];
  const executables = { ...defaultExecutables, ...options.executables };
  const output = { stdout: process.stdout, stderr: process.stderr, ...options.output };
  if (resume === undefined) {
    await generateAgentConfig({
      workspace,
      target: spec.rulesyncTarget,
      rulesync: executables.rulesync,
    });
    await spec.prepareHome(home);
  }
  const base: ProcessRequest = {
    command: executables[provider],
    args: [],
    cwd: workspace,
    env: childEnvironment(process.env, {
      ...spec.runEnvironment,
      [spec.configHomeVariable]: home,
    }),
  };
  const agent = await agentRequest(
    base,
    options.pathEntries ?? [],
    options.environment ?? {},
  );
  const lastMessageFile = await gitPath(workspace, "nibfin-last-message");
  const schemaFile = await gitPath(workspace, "nibfin-result-schema.json");
  await rm(lastMessageFile, { force: true });
  if (resume === undefined) {
    await options.beforeStart?.();
  }
  try {
    const schema = JSON.stringify(options.schema);
    if (spec.schemaInFile) {
      await writeSchemaFile(schemaFile, schema);
    }
    const model = options.model ?? spec.defaultModel;
    const observation: Observation = {
      loginSignal: false,
      usageLimit: undefined,
      result: undefined,
      session: undefined,
      structured: undefined,
      usage: spec.usageCollector(model),
    };
    const runUsage = () => observation.usage.usage(options.previousUsage);
    const log = { sink: output.stdout, state: { ...newLogState(), runUsage } };
    // The raw stdout is not forwarded: it holds tool results, which can carry
    // credentials. The log gets the summary written per line instead.
    const status = await runStreaming({
      ...agent,
      args: spec.headlessArgs({ model, lastMessageFile, schema, schemaFile, resume }),
      stdin: options.prompt,
      stdout: { write: () => true },
      stderr: output.stderr,
      onLine: (line) => onStdoutLine(spec, observation, log, line),
    });
    const usage = runUsage();
    const exhausted = structuredExhausted(observation);
    if (status.exitCode !== 0 && !exhausted) {
      throw await failure(provider, status, observation, base, usage);
    }
    const finalMessage = await spec.readFinalMessage(observation.result, lastMessageFile);
    const structured = exhausted
      ? undefined
      : spec.readStructured(observation.structured?.value, finalMessage);
    return {
      exitCode: status.exitCode,
      finalMessage: finalMessage ?? "",
      structured,
      session: observation.session,
      usage,
    };
  } finally {
    await rm(lastMessageFile, { force: true });
    // Recursive, so whatever stands at the path then (even a directory) is gone.
    await rm(schemaFile, { force: true, recursive: true });
  }
}
