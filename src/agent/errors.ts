import type { RunUsage } from "./usage.ts";

export type AgentErrorCode =
  | "AGENT_RUN_FAILED"
  | "AGENT_LOGIN_REQUIRED"
  | "AGENT_USAGE_LIMIT"
  | "AGENT_CONFIG_GENERATION_FAILED"
  | "AGENT_CONFIG_INVALID"
  | "AGENT_LOGIN_PROTECTION_FAILED";

export interface AgentErrorDetails {
  /** The CLI's own exit code; `null` when a signal ended it. */
  exitCode?: number | null;
  /** The command that renews the provider login. */
  loginCommand?: string;
  /**
   * When the provider's usage limit resets, as Nibfin displays it; absent when the
   * CLI did not report it.
   */
  usageLimitReset?: string;
  /** Output captured from a tool whose output is not streamed to the Job. */
  output?: string;
  cause?: unknown;
  /** What the failed run used; only a run whose CLI started has it. */
  usage?: RunUsage;
}

/** A failure that names its cause and keeps the tool's original exit code. */
export class AgentError extends Error {
  readonly code: AgentErrorCode;
  readonly exitCode: number | null | undefined;
  readonly loginCommand: string | undefined;
  readonly usageLimitReset: string | undefined;
  readonly output: string | undefined;
  readonly usage: RunUsage | undefined;

  constructor(code: AgentErrorCode, message: string, details: AgentErrorDetails) {
    super(message, { cause: details.cause });
    this.name = "AgentError";
    this.code = code;
    this.exitCode = details.exitCode;
    this.loginCommand = details.loginCommand;
    this.usageLimitReset = details.usageLimitReset;
    this.output = details.output;
    this.usage = details.usage;
  }
}
