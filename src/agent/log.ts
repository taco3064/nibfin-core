import { isRecord, type JsonRecord, stringField } from "./json.ts";
import type { ByteSink } from "./process.ts";
import { type AgentEvent, claudeUsageLimit } from "./stream.ts";
import {
  addCounts,
  claudeUsageCollector,
  codexUsageCollector,
  type RunUsage,
  type TokenCounts,
  tokenColumns,
} from "./usage.ts";

/**
 * The Job log gets Core's own summary of the agent CLI's event stream instead of the
 * stream itself: tool calls by name and outcome, the agent's own text, the CLI's
 * errors, retries and usage-limit reports, and the session start and end. Tool
 * inputs and results (file contents, command output, fetched pages, MCP responses)
 * are never printed, since a tool can return a credential and Job logs can be public.
 * Only the fields named below are read; every other field and event prints nothing.
 */

/** What the summary of one run remembers between events. */
export interface LogState {
  /** Claude Code's tool names by `tool_use` id, so a result line can name its tool. */
  toolNames: Map<string, string>;
  /**
   * The run's usage as its stream shows it so far, a resumed run's without the
   * earlier run's counts; without it the session end shows its own event's counts.
   */
  runUsage?: () => RunUsage;
}

export function newLogState(): LogState {
  return { toolNames: new Map() };
}

/** Starts every line Core writes for the agent, so none is a workflow command. */
export const logPrefix = "[agent] ";

/**
 * Writes `text` to the Job log, one prefixed line per line of it. The GitHub runner
 * ends a line at `\n`, `\r` and `\r\n` alike, and a line that starts with `::` is a
 * workflow command to it; splitting on all three before prefixing means no line the
 * runner reads can start with `::`.
 */
export function logText(sink: ByteSink, text: string): void {
  const lines = text.split(/\r\n|\r|\n/);
  sink.write(lines.map((line) => `${logPrefix}${line}\n`).join(""));
}

function numberField(record: JsonRecord, key: string): number | undefined {
  const value = record[key];
  return typeof value === "number" ? value : undefined;
}

function records(value: unknown): JsonRecord[] {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

/** The content blocks of a Claude Code `assistant` or `user` message. */
function claudeContent(event: AgentEvent): JsonRecord[] {
  return isRecord(event.message) ? records(event.message.content) : [];
}

function claudeInit(event: AgentEvent): string[] {
  const session = stringField(event, "session_id") ?? "(no id)";
  const model = stringField(event, "model");
  return [`session started: ${session}${model === undefined ? "" : ` (${model})`}`];
}

function claudeAssistant(event: AgentEvent, state: LogState): string[] {
  const lines: string[] = [];
  const error = stringField(event, "error");
  if (error !== undefined) {
    lines.push(`error: ${error}`);
  }
  for (const block of claudeContent(event)) {
    if (block.type === "text") {
      lines.push(stringField(block, "text") ?? "");
    } else if (block.type === "tool_use" || block.type === "server_tool_use") {
      const name = stringField(block, "name") ?? "(unknown)";
      const id = stringField(block, "id");
      if (id !== undefined) {
        state.toolNames.set(id, name);
      }
      lines.push(`tool ${name}`);
    }
  }
  return lines;
}

function claudeUser(event: AgentEvent, state: LogState): string[] {
  return claudeContent(event)
    .filter((block) => block.type === "tool_result")
    .map((block) => {
      const id = stringField(block, "tool_use_id") ?? "";
      const name = state.toolNames.get(id) ?? "(unknown)";
      return `tool ${name}: ${block.is_error === true ? "error" : "ok"}`;
    });
}

function claudeRetry(event: AgentEvent): string[] {
  const attempt = numberField(event, "attempt") ?? "?";
  const max = numberField(event, "max_retries") ?? "?";
  const parts = [`API retry ${attempt}/${max}`];
  const status = numberField(event, "error_status");
  if (status !== undefined) {
    parts.push(`status ${status}`);
  }
  const error = stringField(event, "error");
  if (error !== undefined) {
    parts.push(error);
  }
  const delay = numberField(event, "retry_delay_ms");
  if (delay !== undefined) {
    parts.push(`next in ${delay} ms`);
  }
  return [parts.join(", ")];
}

const claudeLimitStatuses = new Set(["allowed", "allowed_warning", "rejected"]);

function claudeRateLimit(event: AgentEvent): string[] {
  const report = claudeUsageLimit(event);
  if (report === undefined) {
    return [];
  }
  const info = event.rate_limit_info as JsonRecord;
  const status = stringField(info, "status");
  const known = status !== undefined && claudeLimitStatuses.has(status);
  const parts = [`usage limit: ${known ? status : "unknown"}`];
  if (report.type !== undefined) {
    parts.push(report.type);
  }
  if (report.reset !== undefined) {
    parts.push(`resets at ${report.reset}`);
  }
  return [parts.join(", ")];
}

/** The four counts summed over models, `—` for one the CLI did not report. */
function tokensText({ models }: RunUsage): string {
  const total = models.reduce<TokenCounts>(addCounts, {});
  const [uncached, read, written, output] = tokenColumns.map(
    (column) => total[column] ?? "—",
  );
  return (
    `tokens: ${uncached} uncached input, ${read} cache read, ` +
    `${written} cache write, ${output} output`
  );
}

function endUsage(event: AgentEvent): RunUsage {
  const collector = claudeUsageCollector(undefined);
  collector.add(event);
  return collector.usage();
}

function claudeEnd(event: AgentEvent, state: LogState): string[] {
  const subtype = stringField(event, "subtype") ?? "(no subtype)";
  const turns = numberField(event, "num_turns") ?? "?";
  const duration = numberField(event, "duration_ms") ?? "?";
  const isError = event.is_error === true;
  const usage = state.runUsage?.() ?? endUsage(event);
  const lines = [
    `session ended: ${subtype}, is_error ${isError}, ${turns} turns, ${duration} ms, ` +
      tokensText(usage),
  ];
  const errors = Array.isArray(event.errors) ? event.errors : [];
  for (const error of errors) {
    if (typeof error === "string") {
      lines.push(`error: ${error}`);
    }
  }
  const result = stringField(event, "result");
  if (result !== undefined && result !== "") {
    lines.push(`result: ${result}`);
  }
  if (event.structured_output !== undefined) {
    lines.push(`structured output: ${JSON.stringify(event.structured_output)}`);
  }
  return lines;
}

/** The summary lines of one Claude Code `stream-json` event. */
export function claudeLogLines(event: AgentEvent, state: LogState): string[] {
  switch (event.type) {
    case "system":
      if (event.subtype === "init") {
        return claudeInit(event);
      }
      return event.subtype === "api_retry" ? claudeRetry(event) : [];
    case "assistant":
      return claudeAssistant(event, state);
    case "user":
      return claudeUser(event, state);
    case "rate_limit_event":
      return claudeRateLimit(event);
    case "result":
      return claudeEnd(event, state);
    default:
      return [];
  }
}

/**
 * Codex's tool item types and the statuses each documents (`exec_events.rs`). A
 * completed item without one of these statuses is logged as `done`.
 */
const codexToolStatuses = new Map<unknown, readonly string[]>([
  ["command_execution", ["in_progress", "completed", "failed", "declined"]],
  ["file_change", ["in_progress", "completed", "failed"]],
  ["mcp_tool_call", ["in_progress", "completed", "failed"]],
  ["collab_tool_call", ["in_progress", "completed", "failed"]],
  ["web_search", []],
]);

function codexToolName(item: JsonRecord): string {
  switch (item.type) {
    case "command_execution":
      return "command";
    case "file_change":
      return "file change";
    case "mcp_tool_call": {
      const server = stringField(item, "server") ?? "(unknown)";
      return `${server}.${stringField(item, "tool") ?? "(unknown)"}`;
    }
    case "collab_tool_call":
      return `collab ${stringField(item, "tool") ?? "(unknown)"}`;
    default:
      return "web search";
  }
}

function codexToolEnd(item: JsonRecord, statuses: readonly string[]): string {
  const status = stringField(item, "status");
  let outcome = status !== undefined && statuses.includes(status) ? status : "done";
  if (outcome === "completed") {
    outcome = "ok";
  }
  const exitCode = item.type === "command_execution"
    ? numberField(item, "exit_code")
    : undefined;
  const exit = exitCode === undefined ? "" : ` (exit code ${exitCode})`;
  return `tool ${codexToolName(item)}: ${outcome}${exit}`;
}

function codexItem(event: AgentEvent): string[] {
  if (!isRecord(event.item)) {
    return [];
  }
  const item = event.item;
  const statuses = codexToolStatuses.get(item.type);
  if (event.type === "item.started") {
    return statuses === undefined ? [] : [`tool ${codexToolName(item)}`];
  }
  if (statuses !== undefined) {
    return [codexToolEnd(item, statuses)];
  }
  if (item.type === "agent_message") {
    return [stringField(item, "text") ?? ""];
  }
  return item.type === "error" ? [`error: ${stringField(item, "message") ?? ""}`] : [];
}

/** The summary lines of one Codex `exec --json` event. */
export function codexLogLines(event: AgentEvent): string[] {
  switch (event.type) {
    case "thread.started":
      return [`session started: ${stringField(event, "thread_id") ?? "(no id)"}`];
    case "item.started":
    case "item.completed":
      return codexItem(event);
    case "error":
      return [`error: ${stringField(event, "message") ?? ""}`];
    case "turn.failed": {
      const error = isRecord(event.error) ? stringField(event.error, "message") : "";
      return [`turn failed: ${error ?? ""}`];
    }
    case "turn.completed": {
      const collector = codexUsageCollector(undefined);
      collector.add(event);
      return [`turn completed, ${tokensText(collector.usage())}`];
    }
    default:
      return [];
  }
}
