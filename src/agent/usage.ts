import { type AgentEvent } from "./stream.ts";
import { isRecord, type JsonRecord, stringField } from "./json.ts";
import { modelPattern } from "./provider.ts";

/** The four token counts; `undefined` is a count the provider does not report. */
export interface TokenCounts {
  uncachedInput?: number;
  cacheRead?: number;
  cacheWrite?: number;
  output?: number;
}

export const tokenColumns = [
  "uncachedInput",
  "cacheRead",
  "cacheWrite",
  "output",
] as const;

export interface ModelUsage extends TokenCounts {
  model: string;
}

/** What one CLI run used, per model. */
export interface RunUsage {
  models: ModelUsage[];
  /** The CLI gave no final report; the counts are what its stream showed. */
  partial: boolean;
}

/** Adds two counts; a column is absent only when neither reports it. */
export function addCounts(a: TokenCounts, b: TokenCounts): TokenCounts {
  const sum: TokenCounts = {};
  for (const column of tokenColumns) {
    if (a[column] !== undefined || b[column] !== undefined) {
      sum[column] = (a[column] ?? 0) + (b[column] ?? 0);
    }
  }
  return sum;
}

/** Collects the usage of one run from its event stream. */
export interface UsageCollector {
  add(event: AgentEvent): void;
  /** `previous` is the usage of the run this one resumed. */
  usage(previous?: RunUsage): RunUsage;
}

function tokenCount(value: unknown): number | undefined {
  return Number.isSafeInteger(value) && (value as number) >= 0
    ? (value as number)
    : undefined;
}

/** The counts `record` holds under the given field names; others stay absent. */
function countsOf(
  record: JsonRecord,
  fields: Readonly<Record<keyof TokenCounts, string>>,
): TokenCounts {
  const counts: TokenCounts = {};
  for (const column of tokenColumns) {
    const value = tokenCount(record[fields[column]]);
    if (value !== undefined) {
      counts[column] = value;
    }
  }
  return counts;
}

/** The field names of Anthropic's `usage` objects. */
const claudeUsageFields = {
  uncachedInput: "input_tokens",
  cacheRead: "cache_read_input_tokens",
  cacheWrite: "cache_creation_input_tokens",
  output: "output_tokens",
};

/** The field names of one model in Claude Code's `modelUsage`. */
const claudeModelFields = {
  uncachedInput: "inputTokens",
  cacheRead: "cacheReadInputTokens",
  cacheWrite: "cacheCreationInputTokens",
  output: "outputTokens",
};

const claudeCounts = (usage: unknown) =>
  isRecord(usage) ? countsOf(usage, claudeUsageFields) : {};

function hasTokens(counts: TokenCounts): boolean {
  return tokenColumns.some((column) => (counts[column] ?? 0) > 0);
}

/** A model name as it is recorded; one Core would not accept is `unknown`. */
function modelName(value: string | undefined): string {
  return value !== undefined && modelPattern.test(value) ? value : "unknown";
}

/** The entries of one name added up. */
function byModel(entries: readonly ModelUsage[]): ModelUsage[] {
  const models = new Map<string, TokenCounts>();
  for (const { model, ...counts } of entries) {
    models.set(model, addCounts(models.get(model) ?? {}, counts));
  }
  return [...models].map(([model, counts]) => ({ model, ...counts }));
}

/** A run always names a model, with no counts when the stream gave none. */
function runUsage(models: ModelUsage[], model: string, partial: boolean): RunUsage {
  return { models: models.length === 0 ? [{ model }] : byModel(models), partial };
}

/**
 * A resumed Claude Code run reports the whole conversation's total in its final
 * `result`, so the earlier run's counts are taken off. A model only the earlier run
 * used is left out.
 */
function withoutPrevious(models: ModelUsage[], previous: RunUsage): ModelUsage[] {
  const rest = models.map((entry) => {
    const before = previous.models.find(({ model }) => model === entry.model);
    const result: ModelUsage = { ...entry };
    for (const column of tokenColumns) {
      const value = result[column];
      if (value !== undefined) {
        result[column] = Math.max(0, value - (before?.[column] ?? 0));
      }
    }
    return { result, earlier: before !== undefined };
  });
  const used = rest.filter(({ result, earlier }) => !earlier || hasTokens(result));
  return (used.length === 0 ? rest : used).map(({ result }) => result);
}

/**
 * Claude Code's usage. The final `result` message's `modelUsage` covers the whole
 * run, sub agents included. Without a `result`, or with the zeroed error `result` of a
 * crashed session, the run is partial and counted from the `assistant` messages'
 * per-step usage, once per message id (parallel tool calls repeat a message).
 */
export function claudeUsageCollector(requested: string | undefined): UsageCollector {
  let init: string | undefined;
  let result: AgentEvent | undefined;
  const steps = new Map<string, ModelUsage>();
  const add = (event: AgentEvent) => {
    if (event.type === "system" && event.subtype === "init") {
      init = stringField(event, "model") ?? init;
    } else if (event.type === "result") {
      result = event;
    } else if (event.type === "assistant" && isRecord(event.message)) {
      const { message } = event;
      const id = stringField(message, "id");
      if (id !== undefined && isRecord(message.usage)) {
        const model = modelName(stringField(message, "model"));
        steps.set(id, { model, ...claudeCounts(message.usage) });
      }
    }
  };
  const usage = (previous?: RunUsage): RunUsage => {
    const model = modelName(init ?? requested);
    const perStep = [...steps.values()].filter(hasTokens);
    if (result === undefined) {
      return runUsage(perStep, model, true);
    }
    const reported = isRecord(result.modelUsage) ? result.modelUsage : {};
    let models = Object.entries(reported).flatMap(([name, entry]): ModelUsage[] =>
      isRecord(entry)
        ? [{ model: modelName(name), ...countsOf(entry, claudeModelFields) }]
        : [],
    );
    const total = claudeCounts(result.usage);
    const failed =
      result.is_error === true ||
      stringField(result, "subtype")?.startsWith("error") === true;
    if (failed && !hasTokens(total) && !models.some(hasTokens) && perStep.length > 0) {
      return runUsage(perStep, model, true);
    }
    if (models.length === 0 && isRecord(result.usage)) {
      models = [{ model, ...total }];
    }
    const own = previous === undefined ? models : withoutPrevious(models, previous);
    return runUsage(own, model, false);
  };
  return { add, usage };
}

/**
 * Codex's usage: the sum of each `turn.completed` report, which covers that turn.
 * `input_tokens` includes the cached ones. No event names the model, so it is the one
 * Core passed, or `default`. A turn that started and never completed, or a run with no
 * completed turn, is partial.
 */
export function codexUsageCollector(requested: string | undefined): UsageCollector {
  const model = requested === undefined ? "default" : modelName(requested);
  const turns: ModelUsage[] = [];
  let open = false;
  const add = (event: AgentEvent) => {
    if (event.type === "turn.started") {
      open = true;
    } else if (event.type === "turn.completed") {
      open = false;
      const usage = isRecord(event.usage) ? event.usage : {};
      const counts = countsOf(usage, {
        uncachedInput: "input_tokens",
        cacheRead: "cached_input_tokens",
        cacheWrite: "cache_write_input_tokens",
        output: "output_tokens",
      });
      if (counts.uncachedInput !== undefined) {
        const cached = counts.cacheRead ?? 0;
        counts.uncachedInput = Math.max(0, counts.uncachedInput - cached);
      }
      turns.push({ model, ...counts });
    }
  };
  return {
    add,
    usage: () => runUsage(turns, model, open || turns.length === 0),
  };
}
