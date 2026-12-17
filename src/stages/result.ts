// Role results. Each role has one result definition; the same definition gives the
// JSON Schema the Claude CLI receives for its structured output, the prompt's Result
// format text and Core's own structural check of the value the CLI returns.
import { isRecord, type JsonRecord } from "../agent/json.ts";

/** The kind of value a result field holds. */
export type FieldType =
  | { kind: "text" }
  | { kind: "texts" }
  | { kind: "enum"; values: readonly string[]; nullable: boolean }
  | { kind: "boolean" }
  | { kind: "objects"; fields: FieldSet }
  | { kind: "object"; fields: FieldSet };

/** One field of a result or of an object in it, with a one-line description. */
export interface Field {
  type: FieldType;
  description: string;
}

export type FieldSet = Readonly<Record<string, Field>>;

/** The fields one outcome needs, and those it may leave absent (`isAbsent`). */
export interface OutcomeFields {
  required: readonly string[];
  optional?: readonly string[];
}

/** A role's result: its outcomes, its fields and the note that ends its instructions. */
export interface ResultDefinition<Outcome extends string = string> {
  outcomes: Readonly<Record<Outcome, OutcomeFields>>;
  fields: FieldSet;
  note: string;
}

export function text(description: string): Field {
  return { type: { kind: "text" }, description };
}

export function texts(description: string): Field {
  return { type: { kind: "texts" }, description };
}

/** A string from `values`; a nullable one is written `null` when unused. */
export function choice(
  values: readonly string[],
  description: string,
  nullable: boolean,
): Field {
  return { type: { kind: "enum", values, nullable }, description };
}

export function flag(description: string): Field {
  return { type: { kind: "boolean" }, description };
}

export function objects(fields: FieldSet, description: string): Field {
  return { type: { kind: "objects", fields }, description };
}

/** An object that is written `null` when unused. */
export function nullableObject(fields: FieldSet, description: string): Field {
  return { type: { kind: "object", fields }, description };
}

/** The `reason` of a `blocked` outcome, shared by several roles. */
export const blockedReason = text("The underlying cause and evidence.");

/**
 * Whether a field value counts as absent: a missing key, `null`, an empty or
 * whitespace-only string, or an empty list. Every field but `outcome` follows it.
 */
export function isAbsent(value: unknown): boolean {
  return (
    value === undefined ||
    value === null ||
    (typeof value === "string" && value.trim() === "") ||
    (Array.isArray(value) && value.length === 0)
  );
}

/** A result value that fails a role's check; it carries only the reason. */
export class ResultCheckError extends Error {
  readonly reason: string;

  constructor(reason: string) {
    super(`The agent result is invalid: ${reason}`);
    this.name = "ResultCheckError";
    this.reason = reason;
  }
}

export function invalidResult(reason: string): ResultCheckError {
  return new ResultCheckError(reason);
}

/** A non-empty string field of a result, else a `ResultCheckError`. */
export function textField(result: JsonRecord, field: string): string {
  const value = result[field];
  if (typeof value !== "string" || value.trim() === "") {
    throw invalidResult(`${field} must be a non-empty string`);
  }
  return value;
}

/**
 * The list of non-empty strings in `result[field]`, read as `[]` when absent; it may
 * be empty only when `allowEmpty`. Anything else is a `ResultCheckError`.
 */
export function textList(
  result: JsonRecord,
  field: string,
  allowEmpty: boolean,
): string[] {
  const value = result[field] ?? [];
  const valid =
    Array.isArray(value) &&
    (allowEmpty || value.length > 0) &&
    value.every((item) => typeof item === "string" && item.trim() !== "");
  if (!valid) {
    const what = allowEmpty ? "a list of" : "a non-empty list of";
    throw invalidResult(`${field} must be ${what} non-empty strings`);
  }
  return value as string[];
}

function quoted(values: readonly string[]): string {
  return values.map((value) => JSON.stringify(value)).join(", ");
}

function objectSchema(fields: FieldSet): JsonRecord {
  return {
    type: "object",
    additionalProperties: false,
    required: Object.keys(fields),
    properties: Object.fromEntries(
      Object.entries(fields).map(([name, field]) => [name, fieldSchema(field)]),
    ),
  };
}

function fieldSchema(field: Field): JsonRecord {
  const { type, description } = field;
  switch (type.kind) {
    case "text":
      return { type: "string", description };
    case "texts":
      return { type: "array", description, items: { type: "string" } };
    case "enum":
      return type.nullable
        ? { type: ["string", "null"], description, enum: [...type.values, null] }
        : { type: "string", description, enum: [...type.values] };
    case "boolean":
      return { type: "boolean", description };
    case "objects":
      return { type: "array", description, items: objectSchema(type.fields) };
    case "object":
      return {
        anyOf: [{ ...objectSchema(type.fields), description }, { type: "null" }],
      };
  }
}

function outcomeField(definition: ResultDefinition): Field {
  const values = Object.keys(definition.outcomes);
  return choice(values, "The outcome of this run.", false);
}

/**
 * The JSON Schema of a role's result for the Claude CLI: an object whose every field is
 * required and which allows no other key, at every level. A field an outcome does
 * not use is written empty (`""`, `[]`, or `null` where the schema allows it).
 */
export function resultSchema(definition: ResultDefinition): JsonRecord {
  return objectSchema({ outcome: outcomeField(definition), ...definition.fields });
}

function typeName(type: FieldType): string {
  switch (type.kind) {
    case "text":
      return "text";
    case "texts":
      return "list of texts";
    case "enum":
      return `one of ${quoted(type.values)}${type.nullable ? ", or null" : ""}`;
    case "boolean":
      return "true or false";
    case "objects":
      return "list of objects";
    case "object":
      return "object or null";
  }
}

function fieldLines(fields: FieldSet, indent: string): string[] {
  return Object.entries(fields).flatMap(([name, field]) => {
    const line = `${indent}- \`${name}\` (${typeName(field.type)}): ${field.description}`;
    const { type } = field;
    const nested =
      type.kind === "objects" || type.kind === "object"
        ? fieldLines(type.fields, `${indent}  `)
        : [];
    return [line, ...nested];
  });
}

function outcomeLine(name: string, uses: OutcomeFields): string {
  const names = (list: readonly string[]) =>
    list.map((field) => `\`${field}\``).join(", ");
  const required = uses.required.length === 0 ? "no other field" : names(uses.required);
  const optional = uses.optional ?? [];
  const empty = optional.length === 0 ? "" : `; ${names(optional)} may be empty`;
  return `- ${JSON.stringify(name)}: ${required}${empty}`;
}

/** The prompt's Result format text for a role, from its definition. */
export function resultInstructions(definition: ResultDefinition): string {
  const outcomes = Object.entries<OutcomeFields>(definition.outcomes);
  return [
    "Return your result through the structured output the CLI provides (the JSON " +
      "schema it was given), not in your message text: Core reads only that " +
      "structured result.",
    "",
    "Set `outcome` to one of the outcomes below and fill the fields it uses. The " +
      'schema lists every field for every outcome: write "" for a text, [] for a ' +
      "list and null for a value that may be null when the outcome does not use it, " +
      "inside list items too.",
    "",
    "Outcomes and the fields each one uses:",
    "",
    ...outcomes.map(([name, uses]) => outcomeLine(name, uses)),
    "",
    "Fields:",
    "",
    ...fieldLines(definition.fields, ""),
    "",
    definition.note,
  ].join("\n");
}

function checkObject(path: string, fields: FieldSet, value: JsonRecord): void {
  for (const [key, item] of Object.entries(value)) {
    if (!Object.hasOwn(fields, key)) {
      throw invalidResult(`${path} has the unknown field ${JSON.stringify(key)}`);
    }
    if (!isAbsent(item)) {
      checkType(`${path}.${key}`, fields[key].type, item);
    }
  }
}

function checkType(path: string, type: FieldType, value: unknown): void {
  switch (type.kind) {
    case "text":
      if (typeof value !== "string") {
        throw invalidResult(`${path} must be a string`);
      }
      return;
    case "texts":
      if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
        throw invalidResult(`${path} must be a list of strings`);
      }
      return;
    case "enum":
      if (typeof value !== "string" || !type.values.includes(value)) {
        throw invalidResult(`${path} must be one of ${quoted(type.values)}`);
      }
      return;
    case "boolean":
      if (typeof value !== "boolean") {
        throw invalidResult(`${path} must be true or false`);
      }
      return;
    case "objects":
      if (!Array.isArray(value) || !value.every(isRecord)) {
        throw invalidResult(`${path} must be a list of objects`);
      }
      value.forEach((item, index) => checkObject(`${path}[${index}]`, type.fields, item));
      return;
    case "object":
      if (!isRecord(value)) {
        throw invalidResult(`${path} must be an object or null`);
      }
      checkObject(path, type.fields, value);
  }
}

/**
 * Core's structural check of a result value against its definition. It rejects a
 * value that is not an object, an unknown key (at any level), an outcome outside the
 * definition, a wrong type, a required field that is absent and a field with content
 * the outcome does not use. It returns the value with every absent field left out;
 * the role's parser checks the rest.
 */
export function checkResult<Outcome extends string>(
  definition: ResultDefinition<Outcome>,
  value: unknown,
): JsonRecord & { outcome: Outcome } {
  if (!isRecord(value)) {
    throw invalidResult("the result is not a JSON object");
  }
  const names = Object.keys(definition.outcomes) as Outcome[];
  const outcome = names.find((name) => name === value.outcome);
  if (outcome === undefined) {
    throw invalidResult(`outcome must be one of ${quoted(names)}`);
  }
  const uses: OutcomeFields = definition.outcomes[outcome];
  const used = new Set([...uses.required, ...(uses.optional ?? [])]);
  const result: JsonRecord & { outcome: Outcome } = { outcome };
  for (const [key, item] of Object.entries(value)) {
    if (key === "outcome") {
      continue;
    }
    if (!Object.hasOwn(definition.fields, key)) {
      throw invalidResult(`unknown field ${JSON.stringify(key)}`);
    }
    if (isAbsent(item)) {
      continue;
    }
    checkType(key, definition.fields[key].type, item);
    if (!used.has(key)) {
      throw invalidResult(`${key} is not used by outcome ${JSON.stringify(outcome)}`);
    }
    result[key] = item;
  }
  const missing = uses.required.find((key) => !Object.hasOwn(result, key));
  if (missing !== undefined) {
    throw invalidResult(`${missing} is required for outcome ${JSON.stringify(outcome)}`);
  }
  return result;
}

/** The fence and info string of a line that opens a fenced block, if it does. */
function fenceOpening(line: string): { fence: string; info: string } | undefined {
  const open = /^(`{3,})(.*)$/.exec(line);
  return open === null ? undefined : { fence: open[1], info: open[2] };
}

/** Whether `line` closes a fenced block opened with `fence`, as in Markdown. */
function closesFence(line: string, fence: string): boolean {
  return /^`+$/.test(line) && line.length >= fence.length;
}

/**
 * The text of every complete fenced block whose info string is exactly `info`, in
 * order. As in Markdown, the fence may be longer than 3 backticks (a body may contain
 * ```), and the block closes at a line of only backticks at least as long as its
 * opening fence.
 */
export function fencedBlocks(text: string, info: string): string[] {
  let block: string[] | undefined;
  let fence = "";
  const blocks: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (block === undefined) {
      const open = fenceOpening(line);
      if (open?.info === info) {
        block = [];
        fence = open.fence;
      }
    } else if (closesFence(line, fence)) {
      blocks.push(block.join("\n"));
      block = undefined;
    } else {
      block.push(line);
    }
  }
  return blocks;
}
