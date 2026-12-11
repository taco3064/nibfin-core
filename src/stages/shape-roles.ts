import { scriptedWriterFile } from "./deliver-roles.ts";
import type { StageRole } from "./prompt.ts";
import {
  amendmentFields,
  type IssueAmendment,
  parseIssueAmendment,
} from "./repair-roles.ts";
import {
  blockedReason,
  checkResult,
  invalidResult,
  type ResultDefinition,
  text,
  textField,
  textList,
  texts,
} from "./result.ts";

const authorResult: ResultDefinition<"ready" | "blocked"> = {
  outcomes: { ready: { required: ["shape"] }, blocked: { required: ["reason"] } },
  fields: {
    shape: text("The complete proposed Shape, Markdown."),
    reason: blockedReason,
  },
  note:
    "The stage posts `shape` or `reason` on the Issue as written, so follow the " +
    "skill's Disclosure rules. Do not start `shape` with a `<!-- nibfin:` marker; " +
    "the stage adds it.",
};

export const shapeAuthorRole: StageRole = {
  name: "shape-author",
  title: "Shape Author",
  skill: "shape",
  work: "shape",
  readOnly: true,
  result: authorResult,
};

const validatorResult: ResultDefinition<"approved" | "changes-required" | "blocked"> = {
  outcomes: {
    approved: { required: [] },
    "changes-required": { required: ["findings"] },
    blocked: { required: ["reason"] },
  },
  fields: {
    findings: texts("Each targeted finding."),
    reason: blockedReason,
  },
  note:
    "The stage posts `reason` on the Issue as written, so follow the skill's " +
    "Disclosure rules.",
};

export const shapeValidatorRole: StageRole = {
  name: "shape-validator",
  title: "Shape Validator",
  skill: "shape",
  work: "shape",
  readOnly: true,
  result: validatorResult,
};

export type AuthorResult =
  { outcome: "ready"; shape: string } | { outcome: "blocked"; reason: string };

export type ValidatorResult =
  | { outcome: "approved" }
  | { outcome: "changes-required"; findings: string[] }
  | { outcome: "blocked"; reason: string };

/** Line endings as GitHub keeps them, without surrounding blank space. */
function normalize(text: string): string {
  return text.replace(/\r\n?/g, "\n").trim();
}

const rulesLabel = "Proposal rules:";
const rulesLine = /^Proposal rules: (none|R\d+\.\d+(, R\d+\.\d+)*)$/;

/**
 * Rejects a malformed `Proposal rules:` line, the one that lists the product
 * authority's rule ids a change touches: a line starting with the label at column 1,
 * fenced blocks included, must be the only one and hold `none` or distinct ids. A
 * Shape without the line passes: only the Validator reads the authority, so only it
 * can tell whether one is due.
 */
function checkRulesLine(shape: string): void {
  const lines = shape.split("\n").filter((line) => line.startsWith(rulesLabel));
  if (lines.length === 0) {
    return;
  }
  if (lines.length > 1) {
    throw invalidResult(`shape must have at most one "${rulesLabel}" line`);
  }
  const ids = rulesLine.exec(lines[0])?.[1].split(", ");
  if (ids === undefined || new Set(ids).size !== ids.length) {
    throw invalidResult(
      `shape has a malformed line ${JSON.stringify(lines[0])}: write ` +
        `"${rulesLabel} " and then "none" or distinct rule ids such as R1.2, ` +
        'separated by ", "',
    );
  }
}

export function parseAuthorResult(value: unknown): AuthorResult {
  const result = checkResult(authorResult, value);
  if (result.outcome === "blocked") {
    return { outcome: "blocked", reason: textField(result, "reason") };
  }
  const shape = normalize(textField(result, "shape"));
  if (shape.startsWith("<!-- nibfin:")) {
    throw invalidResult("shape must not start with a nibfin marker");
  }
  checkRulesLine(shape);
  return { outcome: "ready", shape };
}

export function parseValidatorResult(value: unknown): ValidatorResult {
  const result = checkResult(validatorResult, value);
  if (result.outcome === "approved") {
    return { outcome: "approved" };
  }
  if (result.outcome === "blocked") {
    return { outcome: "blocked", reason: textField(result, "reason") };
  }
  return { outcome: "changes-required", findings: textList(result, "findings", false) };
}

const choiceResult: ResultDefinition<"amend" | "blocked"> = {
  outcomes: {
    amend: {
      required: ["changeSummary"],
      optional: ["body", "blockedBy", "notApplied"],
    },
    blocked: { required: ["reason"] },
  },
  fields: {
    ...amendmentFields("One line: what changed."),
    notApplied: texts("Each part of the decision Core does not apply."),
    reason: blockedReason,
  },
  note:
    'An empty `body` ("") leaves the body as it is; `blockedBy` lists only Issue ' +
    "URLs to add as Blocked by (empty when none). The body keeps every `Origin:` " +
    "line of the current body. The `notApplied` key is always present: one item per " +
    "part of the decision that is not a change to the Issue body or its Blocked by " +
    "(for example a label, a CI rerun or closing the Issue); an empty list means " +
    "there is none. Core does not perform these parts. The stage writes `body` as " +
    "the Issue body and posts `changeSummary`, each `notApplied` item or `reason` on " +
    "the Issue as written, so they must be safe at the Issue repository's " +
    "visibility: follow the skill's Disclosure rules.",
};

/**
 * Turns a Collaborator's decision on a repair record (an option, or their own words)
 * into the Issue change it asks for, and lists the parts of it Core does not apply
 * (Proposal R4.51). Core writes the change; this role does not shape.
 */
export const shapeChoiceRole: StageRole = {
  name: "shape-choice",
  title: "Shape Author (chosen option)",
  skill: "shape",
  work: "shape",
  readOnly: true,
  result: choiceResult,
};

export type ChoiceResult =
  | (IssueAmendment & { outcome: "amend"; notApplied: string[] })
  | { outcome: "blocked"; reason: string };

/**
 * The choice role's result: an Issue change checked by `parseIssueAmendment` against
 * `currentBody` (an empty change is valid: the decision may leave the Issue as it
 * is) with `notApplied`, a list of non-empty strings (read as empty when absent), or
 * blocked. Anything else is invalid.
 */
export function parseChoiceResult(value: unknown, currentBody: string): ChoiceResult {
  const result = checkResult(choiceResult, value);
  if (result.outcome === "blocked") {
    return { outcome: "blocked", reason: textField(result, "reason") };
  }
  const amendment = parseIssueAmendment(result, currentBody, true);
  const notApplied = textList(result, "notApplied", true);
  return { outcome: "amend", ...amendment, notApplied };
}

/**
 * The scripted Shape Author's result when the Issue's script sets none: a short fixed
 * Shape for Issue `issue` that names the file the scripted Writer adds by default.
 */
export function defaultAuthorResult(issue: number) {
  const shape = [
    "## Goal",
    "",
    `Add the file \`${scriptedWriterFile(issue)}\` for Issue #${issue}.`,
    "",
    "Proposal rules: none",
    "",
    "## Implementation plan",
    "",
    `1. Add \`${scriptedWriterFile(issue)}\` with one line naming the Issue.`,
  ].join("\n");
  return { outcome: "ready", shape };
}

/** The scripted Shape Validator's result when the Issue's script sets none. */
export const defaultValidatorResult = { outcome: "approved" };

/** The scripted choice role's result when the Issue's script sets none: no change. */
export const defaultChoiceResult = {
  outcome: "amend",
  body: null,
  blockedBy: [],
  changeSummary: "The scripted run leaves the Issue as it is.",
  notApplied: [],
};
