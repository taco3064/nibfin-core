// The repair agent's role and result (#778, Proposal R4.41–R4.48): Core accepts only
// the four outcomes below, each with its classes, and checks every field.
import { isRecord, type JsonRecord } from "../agent/json.ts";
import type { IssueRef } from "../github/index.ts";
import type { StageRole } from "./prompt.ts";
import { maxAutomaticReruns } from "./repair-record.ts";
import {
  checkResult,
  choice,
  type FieldSet,
  flag,
  invalidResult,
  isAbsent,
  nullableObject,
  objects,
  type ResultDefinition,
  text,
  textField,
  textList,
  texts,
} from "./result.ts";

/** The classes of R4.41, by letter. */
export const repairClasses = {
  A: "external temporary problem",
  B: "Nibfin flow error",
  C: "unrelated flaky test",
  D: "Issue correction",
  E: "product decision",
  F: "operation or manual action",
} as const;

export type RepairClass = keyof typeof repairClasses;

/** A class as a record category: its letter, then its name. */
export const categoryOf = (kind: RepairClass) => `${kind}, ${repairClasses[kind]}`;

type RepairOutcome = "RERUN" | "AMEND" | "DECIDE" | "FOLLOW_UP";

/** Which classes each outcome takes; anything else is an invalid result. */
const classesOf: Record<RepairOutcome, readonly RepairClass[]> = {
  RERUN: ["A", "B", "C"],
  AMEND: ["D"],
  DECIDE: ["E"],
  FOLLOW_UP: ["A", "B", "C", "D", "E", "F"],
};

export interface RepairOption {
  title: string;
  consequence: string;
  issueChange: string;
  recommended: boolean;
}

/** A follow-up step: its text with a link, a command, or both. */
export interface RepairStep {
  text: string;
  link?: string;
  command?: string;
}

interface RepairBase {
  class: RepairClass;
  summary: string;
  evidence: string[];
}

export type RepairResult = RepairBase &
  (
    | { outcome: "RERUN" }
    | {
        outcome: "AMEND";
        /** The full new Issue body; `null` when only `Blocked by` is added. */
        body: string | null;
        /** Issue URLs to add as native Blocked by. */
        blockedBy: string[];
        changeSummary: string;
      }
    | { outcome: "DECIDE"; options: RepairOption[] }
    | {
        outcome: "FOLLOW_UP";
        steps: RepairStep[];
        /** Only for B. */
        bugReport?: { title: string; body: string };
      }
  );

/** The fields of an Issue change, shared by the repair and the choice results. */
export function amendmentFields(changeSummary: string): FieldSet {
  return {
    body: text('The complete new Issue body; "" leaves the body as it is.'),
    blockedBy: texts("Issue URLs to add as Blocked by."),
    changeSummary: text(changeSummary),
  };
}

const shared = ["class", "summary", "evidence"];

const repairResult: ResultDefinition<RepairOutcome> = {
  outcomes: {
    RERUN: { required: shared },
    AMEND: { required: [...shared, "changeSummary"], optional: ["body", "blockedBy"] },
    DECIDE: { required: [...shared, "options"] },
    FOLLOW_UP: { required: [...shared, "steps"], optional: ["bugReport"] },
  },
  fields: {
    class: choice(Object.keys(repairClasses), "The class of the stop.", false),
    summary: text("One sentence."),
    evidence: texts("Each fact with its source."),
    ...amendmentFields("What changed, why, and the evidence."),
    options: objects(
      {
        title: text("The option's title."),
        consequence: text("One sentence; the recommended one ends with why."),
        issueChange: text("How the Issue would change."),
        recommended: flag("Whether this is the recommended option."),
      },
      "The options a person decides between.",
    ),
    steps: objects(
      {
        text: text("The step."),
        link: text("An https URL for the step."),
        command: text("A command to copy."),
      },
      "The steps a person takes.",
    ),
    bugReport: nullableObject(
      { title: text("The title."), body: text("The Markdown body.") },
      "The bug report for class B.",
    ),
  },
  note:
    "RERUN takes class A, B or C; AMEND only D; DECIDE only E, with 2 to 4 options " +
    "and exactly one recommended; FOLLOW_UP any class. Each step has a `link`, a " +
    "`command` or both. `bugReport` is required for class B with FOLLOW_UP and null " +
    "otherwise. AMEND has a non-empty `body` or a non-empty `blockedBy`, keeps " +
    "every `Origin:` line of the current body, and `blockedBy` holds Issue URLs. " +
    "Core posts the summary, evidence, change summary, options, steps and bug " +
    "report on the Issue as written, so they must be safe at the Issue " +
    "repository's visibility (see the Visibility section): when it is public, quote " +
    "no private source excerpts, private Issue text, internal logs or secrets from " +
    "another repository. An `internal` repository counts as private.",
};

export const repairRole: StageRole = {
  name: "repair",
  title: "Repair",
  skill: "repair",
  work: "repair",
  readOnly: true,
  result: repairResult,
};

/** What the parser checks a result against. */
export interface RepairParseContext {
  /** The Issue body the agent was given (AMEND keeps its `Origin:` lines). */
  body: string;
  /**
   * The automatic steps this cause already had: AMEND is invalid after one, RERUN
   * after `maxAutomaticReruns`.
   */
  steps: number;
}

const issueUrlPattern =
  /^https:\/\/github\.com\/[A-Za-z0-9-]+\/[A-Za-z0-9._-]+\/issues\/[1-9]\d*$/;

/** The Issue of a URL that matches `issueUrlPattern`. */
export function parseIssueUrl(url: string): IssueRef {
  const [, owner, repo, number] =
    /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/issues\/(\d+)$/.exec(url)!;
  return { owner, repo, number: Number(number) };
}

function originLines(body: string): string[] {
  return body
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith("Origin: "));
}

/** An Issue change an agent returned: the full new body or `null`, and edges to add. */
export interface IssueAmendment {
  body: string | null;
  /** Issue URLs to add as native Blocked by. */
  blockedBy: string[];
  changeSummary: string;
}

/**
 * Checks an Issue change in a checked result: an absent `body` leaves the body as
 * it is (`null`), `blockedBy` holds Issue URLs (`[]` when absent), every `Origin: `
 * line of `currentBody` is kept (Scope relies on them), and there is a
 * `changeSummary`. An empty change (no body, no edge) is invalid unless
 * `allowEmpty`.
 */
export function parseIssueAmendment(
  result: JsonRecord,
  currentBody: string,
  allowEmpty: boolean,
): IssueAmendment {
  const raw = result.body;
  const body = typeof raw === "string" && !isAbsent(raw) ? raw : null;
  const blockedBy = textList(result, "blockedBy", true);
  if (!blockedBy.every((url) => issueUrlPattern.test(url))) {
    throw invalidResult("blockedBy must hold Issue URLs");
  }
  if (!allowEmpty && body === null && blockedBy.length === 0) {
    throw invalidResult("AMEND needs a body or a blockedBy");
  }
  if (body !== null) {
    const kept = new Set(originLines(body));
    if (!originLines(currentBody).every((line) => kept.has(line))) {
      throw invalidResult("body must keep every Origin: line");
    }
  }
  return { body, blockedBy, changeSummary: textField(result, "changeSummary") };
}

function parseOptions(result: JsonRecord): RepairOption[] {
  const options = (result.options as JsonRecord[]).map((option) => {
    if (typeof option.recommended !== "boolean") {
      throw invalidResult("each option needs recommended: true or false");
    }
    return {
      title: textField(option, "title"),
      consequence: textField(option, "consequence"),
      issueChange: textField(option, "issueChange"),
      recommended: option.recommended,
    };
  });
  if (options.length < 2 || options.length > 4) {
    throw invalidResult("DECIDE needs 2 to 4 options");
  }
  if (options.filter((option) => option.recommended).length !== 1) {
    throw invalidResult("exactly one option must be recommended");
  }
  return options;
}

function optionalText(value: JsonRecord, field: string): string | undefined {
  return isAbsent(value[field]) ? undefined : textField(value, field);
}

function parseSteps(result: JsonRecord): RepairStep[] {
  return (result.steps as JsonRecord[]).map((step) => {
    const link = optionalText(step, "link");
    const command = optionalText(step, "command");
    if (link === undefined && command === undefined) {
      throw invalidResult("each step needs a link or a command");
    }
    if (link !== undefined && !/^https:\/\/\S+$/.test(link)) {
      throw invalidResult("a step's link must be an https URL");
    }
    return {
      text: textField(step, "text"),
      ...(link === undefined ? {} : { link }),
      ...(command === undefined ? {} : { command }),
    };
  });
}

function parseFollowUp(result: JsonRecord, kind: RepairClass) {
  const steps = parseSteps(result);
  const report = result.bugReport;
  if (kind !== "B") {
    if (report !== undefined) {
      throw invalidResult("bugReport is only for class B");
    }
    return { outcome: "FOLLOW_UP" as const, steps };
  }
  if (!isRecord(report)) {
    throw invalidResult("class B needs a bugReport");
  }
  const title = textField(report, "title");
  const bugReport = { title, body: textField(report, "body") };
  return { outcome: "FOLLOW_UP" as const, steps, bugReport };
}

/**
 * The repair agent's result: `class` A–F, a one-line `summary`, a non-empty
 * `evidence` list and one outcome with the classes it takes (`classesOf`). RERUN is
 * invalid once the cause used its reruns (R4.42), AMEND once it had any automatic
 * step (R4.44, R4.47). Any violation is an invalid result.
 */
export function parseRepairResult(
  value: unknown,
  context: RepairParseContext,
): RepairResult {
  const result = checkResult(repairResult, value);
  const kind = result.class as RepairClass;
  if (!classesOf[result.outcome].includes(kind)) {
    throw invalidResult(`${result.outcome} does not take class ${kind}`);
  }
  if (result.outcome === "RERUN" && context.steps >= maxAutomaticReruns) {
    throw invalidResult(
      `RERUN is not accepted: this cause used its ${maxAutomaticReruns} automatic reruns`,
    );
  }
  if (result.outcome === "AMEND" && context.steps >= 1) {
    throw invalidResult(
      "AMEND is not accepted: this cause already received an automatic step",
    );
  }
  const summary = textField(result, "summary");
  if (/[\r\n]/.test(summary.trim())) {
    throw invalidResult("summary must be one line");
  }
  const base: RepairBase = {
    class: kind,
    summary: summary.trim(),
    evidence: textList(result, "evidence", false),
  };
  switch (result.outcome) {
    case "RERUN":
      return { ...base, outcome: "RERUN" };
    case "AMEND":
      return {
        ...base,
        outcome: "AMEND",
        ...parseIssueAmendment(result, context.body, false),
      };
    case "DECIDE":
      return { ...base, outcome: "DECIDE", options: parseOptions(result) };
    default:
      return { ...base, ...parseFollowUp(result, kind) };
  }
}

/**
 * The scripted repair agent's result when the Issue's script sets none: a rerun
 * (class A), or once the cause had `maxAutomaticReruns` automatic `steps`, where a
 * rerun is not accepted, one follow-up step that links the Issue `issueUrl` (class C).
 */
export function defaultRepairResult(steps: number, issueUrl: string) {
  const evidence = ["The scripted run read no evidence."];
  if (steps < maxAutomaticReruns) {
    const summary = "The scripted run reruns the stopped stage.";
    return { outcome: "RERUN", class: "A", summary, evidence };
  }
  return {
    outcome: "FOLLOW_UP",
    class: "C",
    summary: "The scripted run leaves the next step to a person.",
    evidence,
    steps: [{ text: "Look at the Issue and continue it by hand.", link: issueUrl }],
  };
}
