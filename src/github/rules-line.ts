// The line `Proposal rules:` that lists the product authority's rule ids a change
// touches (Proposal R3.74), written in a Shape and in the body of every development
// Issue Scope publishes. Pure, so that Core and the Worker both load it.

export const rulesLabel = "Proposal rules:";
const rulesLine = /^Proposal rules: (none|R\d+\.\d+(, R\d+\.\d+)*)$/;

type RulesLine =
  | { kind: "missing" | "several" }
  | { kind: "malformed"; line: string }
  /** The ids, none for `none`. */
  | { kind: "ok"; ids: string[] };

/**
 * What the body says on its rules line: a line starting with the label at column 1,
 * fenced blocks included, must be the only one and hold `none` or distinct ids.
 */
export function readRulesLine(body: string): RulesLine {
  const lines = body.replace(/\r\n?/g, "\n").split("\n")
    .filter((line) => line.startsWith(rulesLabel));
  if (lines.length !== 1) {
    return { kind: lines.length === 0 ? "missing" : "several" };
  }
  const found = rulesLine.exec(lines[0])?.[1];
  const ids = found === undefined || found === "none" ? [] : found.split(", ");
  return found === undefined || new Set(ids).size !== ids.length
    ? { kind: "malformed", line: lines[0] }
    : { kind: "ok", ids };
}

/** What a malformed line should hold, for the message about it. */
export const malformedRulesLine = (line: string) =>
  `has a malformed line ${JSON.stringify(line)}: write "${rulesLabel} " and then ` +
  '"none" or distinct rule ids such as R1.2, separated by ", "';

/** The rules of a Proposal by id. */
export type KnownRules = ReadonlyMap<string, { deleted: boolean }>;

/**
 * Why the body of an Issue cannot be published: a missing, repeated or malformed line,
 * or, with `known`, an id the Proposal does not have or marks as deleted. Without
 * `known` only the format is checked. `proposal` is how the message names it.
 */
export function rulesLineProblem(
  body: string,
  known?: KnownRules,
  proposal = "the Proposal",
): string | undefined {
  const read = readRulesLine(body);
  switch (read.kind) {
    case "missing":
      return `the body lacks the line "${rulesLabel} …" (rule ids or "none")`;
    case "several":
      return `the body has more than one "${rulesLabel}" line`;
    case "malformed":
      return `the body ${malformedRulesLine(read.line)}`;
    case "ok": {
      if (known === undefined) {
        return undefined;
      }
      const unknown = read.ids.find((id) => known.get(id)?.deleted !== false);
      if (unknown === undefined) {
        return undefined;
      }
      const why = known.has(unknown) ? "marks as deleted" : "does not have";
      return `the line names ${unknown}, which ${proposal} ${why}`;
    }
  }
}
