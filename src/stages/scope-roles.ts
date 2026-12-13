import type { JsonRecord } from "../agent/json.ts";
import { hasOriginLine } from "../github/index.ts";
import { blockedByCycle } from "../github/publish-steps.ts";
import { rulesLabel, rulesLineProblem } from "../github/rules-line.ts";
import type { StageRole } from "./prompt.ts";
import type { ProposalRules } from "./scope-rules.ts";
import {
  checkResult,
  choice,
  invalidResult,
  isAbsent,
  objects,
  type ResultDefinition,
  text,
  textField,
  textList,
  texts,
} from "./result.ts";

const disclosureNote =
  "The stage posts `reason` on the request as written, so it must be safe at the " +
  "request repository's visibility (see the Visibility section). When the request " +
  "repository is public, or the material comes from a different private or internal " +
  "repository, the reason names no private source excerpts, private Issue text, " +
  "internal logs or secrets from that repository; it may say in general terms that a " +
  "private repository blocks the judgment, and why. An `internal` repository counts " +
  "as private.";

type InvestigationOutcome =
  | "feasible"
  | "already-covered"
  | "not-feasible"
  | "needs-person";

const investigationResult: ResultDefinition<InvestigationOutcome> = {
  outcomes: {
    feasible: { required: ["reason", "repositories"] },
    "already-covered": { required: ["reason"], optional: ["covering"] },
    "not-feasible": { required: ["reason"] },
    "needs-person": { required: ["reason"] },
  },
  fields: {
    reason: text(
      "feasible: the judgment, the owning repository, the affected surface, the " +
        "request's own Issues and their state; already-covered: the reason and " +
        "evidence; not-feasible: what is missing; needs-person: the clause, decision " +
        "or Issue only a person can settle, and why.",
    ),
    repositories: texts("The owner/repo of each repository the work touches."),
    covering: text("The URL of the covering Issue, when there is one."),
  },
  note:
    `${disclosureNote} Give \`covering\` only for an Issue; cite code, tests and ` +
    "pull requests in `reason`.",
};

export const investigationRole: StageRole = {
  name: "scope-investigation",
  title: "Investigation",
  skill: "shape",
  work: "scope",
  readOnly: true,
  result: investigationResult,
};

type PlanOutcome = "PLAN_READY" | "PLAN_BLOCKED" | "AUTHORITY_UPDATE_REQUIRED";

const planResult: ResultDefinition<PlanOutcome> = {
  outcomes: {
    PLAN_READY: {
      required: ["deduplication", "report", "issues"],
      optional: ["rootCause"],
    },
    PLAN_BLOCKED: { required: ["reason"] },
    AUTHORITY_UPDATE_REQUIRED: { required: ["reason"] },
  },
  fields: {
    deduplication: choice(
      ["verified", "unverified"],
      "Whether deduplication was verified.",
      true,
    ),
    report: text("The Plan output, Markdown."),
    issues: objects(
      {
        key: text("A short unique key."),
        repository: text("For a new Issue: its owner/repo."),
        title: text("For a new Issue: its title."),
        body: text("For a new Issue: its body, with the origin line."),
        reuse: text("For a kept Issue: the URL of one of the request's own Issues."),
        blockedBy: texts("Keys of this list or Issue URLs."),
      },
      "Each planned Issue: a new Issue (repository, title, body) or a kept one " +
        "(reuse).",
    ),
    rootCause: text(
      "For a request opened by the verification line or e2e: the URL of the delivered " +
        "Issue whose change caused the failure; empty when none was found.",
    ),
    reason: text(
      "PLAN_BLOCKED: the gap and evidence; AUTHORITY_UPDATE_REQUIRED: the decision " +
        "that must change.",
    ),
  },
  note:
    `${disclosureNote} With unverified deduplication the stage posts \`report\` on ` +
    "the request the same way, so the same rule applies to it. Each new Issue's " +
    "title and body must be safe at its target " +
    "repository's visibility by the same rule. Every new Issue is in a repository " +
    "with an inventory section, and its body has the line `Origin: <request URL>` " +
    "as plain text. `reuse` names only one of the request's own Issues listed " +
    "above, and a reuse entry leaves `repository`, `title` and `body` empty. " +
    "`blockedBy` names keys of this list or existing Issue URLs, with no " +
    "cycle among keys.",
};

export const planRole: StageRole = {
  name: "scope-plan",
  title: "Plan",
  skill: "scope",
  work: "scope",
  readOnly: true,
  result: planResult,
};

export type InvestigationResult =
  | { outcome: "feasible"; reason: string; repositories: string[] }
  | { outcome: "already-covered"; reason: string; covering: string | null }
  | { outcome: "not-feasible" | "needs-person"; reason: string };

/** An Issue the Plan creates. */
export interface PlannedNewIssue {
  key: string;
  repository: string;
  title: string;
  body: string;
  /** Keys of this plan or existing Issue URLs. */
  blockedBy: string[];
}

/** One of the request's own Issues the Plan keeps, with its body unchanged. */
export interface PlannedReuse {
  key: string;
  reuse: string;
  blockedBy: string[];
}

export type PlannedIssue = PlannedNewIssue | PlannedReuse;

export type PlanResult =
  | {
      outcome: "PLAN_READY";
      deduplication: "verified" | "unverified";
      report: string;
      issues: PlannedIssue[];
      /** The delivered Issue that caused the failure the request reports. */
      rootCause: string | null;
    }
  | { outcome: "PLAN_BLOCKED" | "AUTHORITY_UPDATE_REQUIRED"; reason: string };

/**
 * The plan the stage hands to publication in its own memory: approved by the
 * stage-supplied feasible judgment and a verified `PLAN_READY` for this request, never
 * by Issue text or comments (Proposal R3.7).
 */
export interface RequestPlan {
  /** The request's URL. */
  request: string;
  /** Why the Proposal rule ids of the new Issues were not checked, if they were not. */
  rulesNote?: string;
  /** The feasible judgment's reason. */
  investigation: string;
  report: string;
  issues: PlannedIssue[];
  /**
   * The URL of the delivered Issue that caused the failure the request reports, whose
   * first Assignee publication moves the request to (Proposal R3.70).
   */
  rootCause: string | null;
}

const repositoryPattern = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;
const issueUrlPattern =
  /^https:\/\/github\.com\/[A-Za-z0-9-]+\/[A-Za-z0-9._-]+\/issues\/\d+$/;

export function isIssueUrl(value: string): boolean {
  return issueUrlPattern.test(value);
}

export function parseInvestigationResult(value: unknown): InvestigationResult {
  const result = checkResult(investigationResult, value);
  const reason = textField(result, "reason");
  switch (result.outcome) {
    case "feasible": {
      const repositories = textList(result, "repositories", false);
      if (!repositories.every((item) => repositoryPattern.test(item))) {
        const why = "repositories must be a non-empty list of owner/repo names";
        throw invalidResult(why);
      }
      return { outcome: "feasible", reason, repositories: [...new Set(repositories)] };
    }
    case "already-covered": {
      const covering = typeof result.covering === "string" ? result.covering : null;
      if (covering !== null && !isIssueUrl(covering)) {
        throw invalidResult("covering must be an Issue URL or empty");
      }
      return { outcome: "already-covered", reason, covering };
    }
    default:
      return { outcome: result.outcome, reason };
  }
}

/** What the stage read, which a plan may refer to. */
export interface PlanContext {
  requestUrl: string;
  /** `owner/repo` of each repository the stage read an inventory for. */
  repositories: ReadonlySet<string>;
  /** The URLs of the request's own Issues. */
  originUrls: ReadonlySet<string>;
  /** The Proposal's rules, or why the ids of a new Issue cannot be checked. */
  rules: ProposalRules;
}

function entryText(entry: JsonRecord, field: string, where: string): string {
  const value = entry[field];
  if (typeof value !== "string" || value.trim() === "") {
    throw invalidResult(`${where}: ${field} must be a non-empty string`);
  }
  return value;
}

/**
 * One checked `issues` entry: a reuse entry when `reuse` is not absent (it takes no
 * `repository`, `title` or `body`), else a new Issue. An absent `blockedBy` means no
 * dependencies.
 */
function parseEntry(
  value: JsonRecord,
  index: number,
  context: PlanContext,
): PlannedIssue {
  const key = entryText(value, "key", `issues[${index}]`);
  const where = `issue ${JSON.stringify(key)}`;
  const blockedBy = isAbsent(value.blockedBy) ? [] : (value.blockedBy as string[]);
  if (!isAbsent(value.reuse)) {
    if (["repository", "title", "body"].some((field) => !isAbsent(value[field]))) {
      throw invalidResult(`${where}: a reuse entry takes no repository, title or body`);
    }
    const reuse = entryText(value, "reuse", where);
    if (!context.originUrls.has(reuse)) {
      const why = `${where}: reuse ${reuse} is not one of the request's own Issues`;
      throw invalidResult(why);
    }
    return { key, reuse, blockedBy };
  }
  const repository = entryText(value, "repository", where);
  if (!context.repositories.has(repository)) {
    throw invalidResult(`${where}: the stage read no inventory of ${repository}`);
  }
  const title = entryText(value, "title", where);
  const body = entryText(value, "body", where);
  if (!hasOriginLine(body, context.requestUrl)) {
    const why = `${where}: the body lacks the line Origin: ${context.requestUrl}`;
    throw invalidResult(why);
  }
  const problem = rulesLineProblem(body, context.rules.rules);
  if (problem !== undefined) {
    throw invalidResult(`${where}: ${problem}`);
  }
  return { key, repository, title, body, blockedBy };
}

/** Rejects unknown edge targets, self-edges and cycles among keys. */
function checkEdges(issues: readonly PlannedIssue[]): void {
  const byKey = new Map(issues.map((issue) => [issue.key, issue]));
  for (const issue of issues) {
    const where = `issue ${JSON.stringify(issue.key)}`;
    for (const target of issue.blockedBy) {
      if (!byKey.has(target) && !isIssueUrl(target)) {
        throw invalidResult(
          `${where}: blockedBy ${target} is neither a key nor an Issue URL`,
        );
      }
      if (target === issue.key || ("reuse" in issue && target === issue.reuse)) {
        throw invalidResult(`${where} is blocked by itself`);
      }
    }
  }
  const cycle = blockedByCycle(issues);
  if (cycle !== undefined) {
    throw invalidResult(`blockedBy has a cycle: ${cycle.join(" -> ")}`);
  }
}

export function parsePlanResult(value: unknown, context: PlanContext): PlanResult {
  const result = checkResult(planResult, value);
  if (result.outcome !== "PLAN_READY") {
    return { outcome: result.outcome, reason: textField(result, "reason") };
  }
  const deduplication = result.deduplication as "verified" | "unverified";
  const report = textField(result, "report");
  const issues = result.issues as JsonRecord[];
  const parsed = issues.map((entry, index) => parseEntry(entry, index, context));
  const keys = new Set<string>();
  const reused = new Set<string>();
  for (const issue of parsed) {
    if (keys.has(issue.key)) {
      throw invalidResult(`key ${JSON.stringify(issue.key)} is duplicated`);
    }
    keys.add(issue.key);
    if ("reuse" in issue) {
      if (reused.has(issue.reuse)) {
        throw invalidResult(`${issue.reuse} is reused twice`);
      }
      reused.add(issue.reuse);
    }
  }
  checkEdges(parsed);
  const rootCause = isAbsent(result.rootCause) ? null : (result.rootCause as string);
  if (rootCause !== null && !isIssueUrl(rootCause)) {
    throw invalidResult("rootCause must be an Issue URL or empty");
  }
  return { outcome: "PLAN_READY", deduplication, report, issues: parsed, rootCause };
}

/** The scripted Investigation's result when the request's script sets none. */
export function defaultInvestigationResult(requestRepository: string) {
  return {
    outcome: "feasible",
    reason: "The scripted run treats the request as feasible.",
    repositories: [requestRepository],
  };
}

/** The request facts a scripted Plan builds on. */
export interface ScriptedPlanRequest {
  url: string;
  /** `owner/repo`. */
  repository: string;
  title: string;
  body: string;
}

/**
 * The scripted Plan's result when the request's script sets none: it reuses each of
 * the request's own Issues (`originUrls`), or with none plans one new Issue in the
 * request repository with the request's title and body (its script block included),
 * the line `Proposal rules: none` when the body has no rules line, and the request's
 * `Origin:` line.
 */
export function defaultPlanResult(
  request: ScriptedPlanRequest,
  originUrls: readonly string[],
) {
  const report = "The scripted run planned the Issues below.";
  if (originUrls.length > 0) {
    const issues = originUrls.map((reuse, index) => ({
      key: `issue-${index + 1}`,
      reuse,
      blockedBy: [],
    }));
    return { outcome: "PLAN_READY", deduplication: "verified", report, issues };
  }
  const origin = `Origin: ${request.url}`;
  const text = request.body.trimEnd();
  const lines = text.split("\n");
  // A line the request body already has stays, and the plan's check judges it.
  const rules = lines.some((line) => line.startsWith(rulesLabel))
    ? ""
    : `${rulesLabel} none`;
  const tail = hasOriginLine(text, request.url) ? "" : origin;
  const body = [text, rules, tail].filter((part) => part !== "").join("\n\n");
  const issue = {
    key: "issue-1",
    repository: request.repository,
    title: request.title,
    body,
    blockedBy: [],
  };
  return { outcome: "PLAN_READY", deduplication: "verified", report, issues: [issue] };
}
