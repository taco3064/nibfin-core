import { enableProjectMcpServers } from "./claude-settings.ts";
import { readOptionalFile } from "./fs.ts";
import { claudeLogLines, codexLogLines, type LogState } from "./log.ts";
import {
  type AgentEvent,
  claudeResult,
  claudeSession,
  claudeStructured,
  claudeUsageLimit,
  codexSession,
  codexUsageLimit,
  isClaudeLoginSignal,
  isCodexLoginSignal,
  type StructuredReport,
  type UsageLimitReport,
} from "./stream.ts";
import {
  claudeUsageCollector,
  codexUsageCollector,
  type UsageCollector,
} from "./usage.ts";

/** A provider whose agent runs through its own CLI. */
export type CliProvider = "codex" | "claude";

/**
 * Every provider a Job can run with: the CLI providers and `scripted`, a test
 * provider that runs no AI and acts on a script in the Issue body.
 */
export type Provider = CliProvider | "scripted";

/** The providers users are offered: messages and help name only these. */
export const providers: readonly CliProvider[] = ["codex", "claude"];

/**
 * The providers a Job accepts from the Nibfin host's own setting, `scripted` included.
 * Only the stage context reads this list; nothing user-facing names it.
 */
export const jobProviders: readonly Provider[] = [...providers, "scripted"];

/** What one headless CLI run is given. */
export interface HeadlessRun {
  model: string | undefined;
  lastMessageFile: string;
  /** The role's result JSON Schema, as JSON text. */
  schema: string;
  /** Where Core writes `schema` for a CLI that reads it from a file. */
  schemaFile: string;
  /** The session this run continues, when it resumes one. */
  resume: string | undefined;
}

/** How Nibfin runs one provider CLI headless and reads its outcome. */
export interface ProviderSpec {
  readonly displayName: string;
  readonly executable: string;
  /** Points the CLI at its config home, where its own login lives. */
  readonly configHomeVariable: string;
  /**
   * Variables every run of this CLI gets on top of the allowlisted Job environment,
   * such as the switch that turns the CLI's auto memory off.
   */
  readonly runEnvironment: Readonly<Record<string, string>>;
  readonly rulesyncTarget: string;
  readonly defaultModel: string | undefined;
  readonly loginStatusArgs: readonly string[];
  /** The CLI reads the result schema from `schemaFile`, not from its arguments. */
  readonly schemaInFile: boolean;
  headlessArgs(run: HeadlessRun): string[];
  isLoginSignal(event: AgentEvent): boolean;
  /** The usage-limit report an event carries; the latest report counts. */
  usageLimitFromEvent(event: AgentEvent): UsageLimitReport | undefined;
  resultFromEvent(event: AgentEvent): string | undefined;
  /** The session id an event reports; the latest one counts. */
  sessionFromEvent(event: AgentEvent): string | undefined;
  /** The structured output an event reports; the latest report counts. */
  structuredFromEvent(event: AgentEvent): StructuredReport | undefined;
  /** Collects one run's token counts; `model` is the one Core asks the CLI for. */
  usageCollector(model: string | undefined): UsageCollector;
  /**
   * What the Job log shows for an event: Core's summary lines, never tool inputs or
   * results. A line may hold line breaks; the caller splits and prefixes it.
   */
  logLines(event: AgentEvent, state: LogState): string[];
  readFinalMessage(
    streamResult: string | undefined,
    lastMessageFile: string,
  ): Promise<string | undefined>;
  /**
   * The run's structured result from the stream's report and the final message;
   * `undefined` when the CLI returned none.
   */
  readStructured(streamValue: unknown, finalMessage: string | undefined): unknown;
  /** Trusts project configuration in the config home before a run. */
  prepareHome(home: string): Promise<void>;
}

/**
 * A model name Core accepts from settings. It starts with a letter or digit and holds
 * no whitespace, so it cannot become another CLI option. Whether the model exists is
 * for the CLI to say.
 */
export const modelPattern = /^[A-Za-z0-9][A-Za-z0-9._:/\[\]-]{0,99}$/;

function modelArgs(flag: string, model: string | undefined): string[] {
  return model === undefined ? [] : [flag, model];
}

/** `text` parsed as JSON, or `undefined` when it is missing or not JSON. */
function parseJson(text: string | undefined): unknown {
  if (text === undefined) {
    return undefined;
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

const claude: ProviderSpec = {
  displayName: "Claude Code",
  executable: "claude",
  configHomeVariable: "CLAUDE_CONFIG_DIR",
  runEnvironment: {
    // Roles share one config home, so nothing a run learns may carry into a later run.
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
    // Runs work without a person and rarely pause for more than 5 minutes, so the
    // dearer 1-hour prompt cache does not pay off (Proposal R6.34).
    FORCE_PROMPT_CACHING_5M: "1",
  },
  rulesyncTarget: "claudecode",
  defaultModel: "opus",
  loginStatusArgs: ["auth", "status"],
  schemaInFile: false,
  headlessArgs: (run) => [
    "-p",
    "--output-format",
    "stream-json",
    "--verbose",
    "--permission-mode",
    "bypassPermissions",
    "--json-schema",
    run.schema,
    ...modelArgs("--model", run.model),
    // A plain resume keeps the session id; the same flags apply to the resumed turn.
    ...(run.resume === undefined ? [] : ["--resume", run.resume]),
  ],
  isLoginSignal: isClaudeLoginSignal,
  usageLimitFromEvent: claudeUsageLimit,
  resultFromEvent: claudeResult,
  sessionFromEvent: claudeSession,
  structuredFromEvent: claudeStructured,
  usageCollector: claudeUsageCollector,
  logLines: claudeLogLines,
  readFinalMessage: (streamResult) => Promise.resolve(streamResult),
  readStructured: (streamValue) => streamValue,
  prepareHome: enableProjectMcpServers,
};

const codex: ProviderSpec = {
  displayName: "Codex",
  executable: "codex",
  configHomeVariable: "CODEX_HOME",
  runEnvironment: {},
  rulesyncTarget: "codexcli",
  defaultModel: undefined,
  loginStatusArgs: ["login", "status"],
  schemaInFile: true,
  // Every option comes before the subcommand, so `codex exec` itself parses it for a
  // new run and for `resume` alike.
  headlessArgs: (run) => [
    "exec",
    "--json",
    "--trust",
    "--dangerously-bypass-approvals-and-sandbox",
    // Auto memory off for this run only; the shared `config.toml` stays untouched.
    "-c",
    "features.memories=false",
    "-o",
    run.lastMessageFile,
    "--output-schema",
    run.schemaFile,
    ...modelArgs("-m", run.model),
    ...(run.resume === undefined ? [] : ["resume", run.resume]),
    "-",
  ],
  isLoginSignal: isCodexLoginSignal,
  usageLimitFromEvent: codexUsageLimit,
  resultFromEvent: () => undefined,
  sessionFromEvent: codexSession,
  structuredFromEvent: () => undefined,
  usageCollector: codexUsageCollector,
  logLines: codexLogLines,
  readFinalMessage: (_streamResult, lastMessageFile) => readOptionalFile(lastMessageFile),
  // With `--output-schema` the last message is the JSON result itself.
  readStructured: (_streamValue, finalMessage) => parseJson(finalMessage),
  // `--trust` saves project trust through Codex's own config editor.
  prepareHome: () => Promise.resolve(),
};

export const providerSpecs: Readonly<Record<CliProvider, ProviderSpec>> = {
  claude,
  codex,
};

/** The re-login command shown when a provider login is missing or expired. */
export function loginCommand(provider: CliProvider): string {
  return `gh nibfin login ${provider}`;
}
