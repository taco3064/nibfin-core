import { enableProjectMcpServers } from "./claude-settings.ts";
import { readOptionalFile } from "./fs.ts";
import {
  type AgentEvent,
  claudeResult,
  claudeUsageLimit,
  codexUsageLimit,
  isClaudeLoginSignal,
  isCodexLoginSignal,
  type UsageLimitReport,
} from "./stream.ts";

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
 * The providers a Job accepts from the Runner's own setting, `scripted` included.
 * Only the stage context reads this list; nothing user-facing names it.
 */
export const jobProviders: readonly Provider[] = [...providers, "scripted"];

/** Whether `provider` runs its agent through a CLI. */
export function isCliProvider(provider: Provider): provider is CliProvider {
  return provider !== "scripted";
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
  headlessArgs(model: string | undefined, lastMessageFile: string): string[];
  isLoginSignal(event: AgentEvent): boolean;
  /** The usage-limit report an event carries; the latest report counts. */
  usageLimitFromEvent(event: AgentEvent): UsageLimitReport | undefined;
  resultFromEvent(event: AgentEvent): string | undefined;
  readFinalMessage(
    streamResult: string | undefined,
    lastMessageFile: string,
  ): Promise<string | undefined>;
  /** Trusts project configuration in the config home before a run. */
  prepareHome(home: string): Promise<void>;
}

function modelArgs(flag: string, model: string | undefined): string[] {
  return model === undefined ? [] : [flag, model];
}

const claude: ProviderSpec = {
  displayName: "Claude Code",
  executable: "claude",
  configHomeVariable: "CLAUDE_CONFIG_DIR",
  // Roles share one config home, so nothing a run learns may carry into a later run.
  runEnvironment: { CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" },
  rulesyncTarget: "claudecode",
  defaultModel: "opus",
  loginStatusArgs: ["auth", "status"],
  headlessArgs: (model) => [
    "-p",
    "--output-format",
    "stream-json",
    "--verbose",
    "--permission-mode",
    "bypassPermissions",
    ...modelArgs("--model", model),
  ],
  isLoginSignal: isClaudeLoginSignal,
  usageLimitFromEvent: claudeUsageLimit,
  resultFromEvent: claudeResult,
  readFinalMessage: (streamResult) => Promise.resolve(streamResult),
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
  headlessArgs: (model, lastMessageFile) => [
    "exec",
    "--json",
    "--trust",
    "--dangerously-bypass-approvals-and-sandbox",
    // Auto memory off for this run only; the shared `config.toml` stays untouched.
    "-c",
    "features.memories=false",
    "-o",
    lastMessageFile,
    ...modelArgs("-m", model),
    "-",
  ],
  isLoginSignal: isCodexLoginSignal,
  usageLimitFromEvent: codexUsageLimit,
  resultFromEvent: () => undefined,
  readFinalMessage: (_streamResult, lastMessageFile) => readOptionalFile(lastMessageFile),
  // `--trust` saves project trust through Codex's own config editor.
  prepareHome: () => Promise.resolve(),
};

export const providerSpecs: Readonly<Record<CliProvider, ProviderSpec>> = {
  claude,
  codex,
};

/** The re-login command shown when a provider login is missing or expired. */
export function loginCommand(provider: CliProvider): string {
  return `gh nibfin login --provider ${provider}`;
}
