// Turning off "Require branches to be up to date before merging" on the default branch,
// as `gh nibfin init` does (Proposal R5.68): in every repository ruleset that requires
// status checks and in classic branch protection, changing nothing else. A ruleset
// inherited from the organisation or enterprise is changed where it is defined, so one
// that requires up to date only gets a note.
import { WorkerError } from "./http.ts";
import type { ProtectionChecks, RepoCalls } from "./init-github.ts";
import { type Rule, rulesetUrl } from "./init-ruleset.ts";
import { settingsUrl } from "./init-settings.ts";
import type { Step } from "./init.ts";

const checksRule = "required_status_checks";
const strictParam = "strict_required_status_checks_policy";
const action = "turn off require up to date";
const noneId = "up-to-date";
const protectionId = "up-to-date:branch-protection";
const rulesetStepId = (id: number) => `up-to-date:ruleset:${id}`;

const object = (value: unknown) =>
  (typeof value === "object" && value !== null ? value : {}) as Record<string, unknown>;

const strictRule = (rule: unknown) => {
  const { type, parameters } = object(rule);
  return type === checksRule && object(parameters)[strictParam] === true;
};

/** Whether a ruleset requires branches to be up to date. */
export const strictOf = (ruleset: Record<string, unknown>) =>
  Array.isArray(ruleset.rules) && ruleset.rules.some(strictRule);

/** `rules` with up to date off in every status check rule, all else kept. */
export const strictOff = (rules: readonly Rule[]): Rule[] =>
  rules.map((rule) => (rule.type === checksRule
    ? { ...rule, parameters: { ...object(rule.parameters), [strictParam]: false } }
    : rule));

interface Common {
  /** The id of its step. */
  step: string;
  name: string;
  strict: boolean;
  url: string;
}

export type RulesetSource = Common & { id: number; data: Record<string, unknown> };
export type ProtectionSource = Common & { protection: ProtectionChecks };

/** A repository ruleset or the branch protection that requires status checks. */
export type Source = RulesetSource | ProtectionSource;

export interface UpToDate {
  sources: Source[];
  /** The inherited rulesets that require up to date. */
  inherited: Array<{ name: string; type: string }>;
  notes: string[];
}

/**
 * Reads what requires status checks on `branch`: `rules` are its active rules and
 * `ruleset` reads one ruleset.
 */
export async function readUpToDate(
  { calls, repo, branch, rules, ruleset }: {
    calls: RepoCalls;
    repo: string;
    branch: string;
    rules: readonly Rule[];
    ruleset: (id: number) => Promise<Record<string, unknown>>;
  },
): Promise<UpToDate> {
  const out: UpToDate = { sources: [], inherited: [], notes: [] };
  const checks = new Map<number, Rule[]>();
  for (const rule of rules.filter(({ type }) => type === checksRule)) {
    const { ruleset_id: id } = rule;
    if (typeof id !== "number" || id === 0) {
      const message = `Reading the rules of the branch ${branch} of ${repo}: GitHub ` +
        `did not name the ruleset of a ${checksRule} rule`;
      throw new WorkerError(502, "REPO_UNREADABLE", message);
    }
    checks.set(id, [...(checks.get(id) ?? []), rule]);
  }
  const rulesUrl = `${settingsUrl(repo)}/rules`;
  for (const id of [...checks.keys()].sort((a, b) => a - b)) {
    const found = checks.get(id)!;
    const { ruleset_source_type: type, ruleset_source: source } = found[0];
    if (type === "Repository") {
      const data = await ruleset(id);
      out.sources.push({
        step: rulesetStepId(id), id, data, name: String(data.name),
        strict: strictOf(data), url: rulesetUrl(data, `${rulesUrl}/${id}`),
      });
      continue;
    }
    if (!found.some(strictRule)) {
      continue;
    }
    let name = String(id);
    let url = type === "Organization" && typeof source === "string" && source !== ""
      ? `https://github.com/organizations/${source}/settings/rules/${id}`
      : rulesUrl;
    // The name and link are best effort: the user may not read an inherited ruleset.
    try {
      const data = await ruleset(id);
      name = typeof data.name === "string" && data.name !== "" ? data.name : name;
      url = rulesetUrl(data, url);
    } catch (error) {
      if (!(error instanceof WorkerError && error.code === "GITHUB_API_FAILED")) {
        throw error;
      }
    }
    const kind = String(type).toLowerCase();
    out.inherited.push({ name, type: kind });
    out.notes.push(`ruleset ${name} of the ${kind} ${String(source)} requires ` +
      "branches to be up to date before merging; init does not change it: turn it " +
      `off at ${url}`);
  }
  const protection = await calls.protectionChecks(branch);
  if (protection !== undefined) {
    out.sources.push({
      step: protectionId, name: `branch protection of ${branch}`, protection,
      strict: protection.strict === true, url: `${settingsUrl(repo)}/branches`,
    });
  }
  return out;
}

/** One step per source, or the single step that says nothing requires status checks. */
export function upToDateSteps({ sources }: UpToDate): Step[] {
  if (sources.length === 0) {
    return [{
      id: noneId,
      action,
      target: "default branch",
      detail: "no ruleset or branch protection of the repository requires status checks",
      current: "not required",
      next: "not required",
      noChange: true,
    }];
  }
  return sources.map((source) => ({
    id: source.step,
    action,
    target: "id" in source ? `ruleset ${source.name}` : source.name,
    detail: source.strict
      ? "Require branches to be up to date before merging"
      : "already off",
    current: source.strict ? "required" : "off",
    next: "off",
    noChange: !source.strict,
  }));
}

export const isUpToDate = (id: string) => id === noneId || id.startsWith(`${noneId}:`);

/**
 * The up-to-date part of what the user confirms. The ruleset `init` completes (`target`,
 * undefined while there is none) can become a source through `init`'s own write of its
 * status checks (`gains`), so it is named by that role, before and after: a hash that
 * changed then would stop a half-done apply.
 */
export function upToDateStates(
  steps: readonly Step[],
  target: number | undefined,
  gains: boolean,
): string[][] {
  const own = "up-to-date:target";
  const ids = steps.map(({ id }) => id)
    .filter((id) => isUpToDate(id) && id !== noneId)
    .map((id) => (target !== undefined && id === rulesetStepId(target) ? own : id));
  if (gains && !ids.includes(own)) {
    ids.push(own);
  }
  return ids.sort().map((id) => [id, "off"]);
}

/**
 * The `PATCH` that turns up to date off in branch protection and keeps its checks. No
 * app is "any source", which GitHub writes as -1.
 */
export function protectionBody(
  { protection, name, url }: ProtectionSource,
  repo: string,
): Record<string, unknown> {
  const { checks, contexts } = protection;
  if (Array.isArray(checks)) {
    return {
      strict: false,
      checks: checks.map(object).map(({ context, app_id: app }) =>
        ({ context, app_id: app ?? -1 })),
    };
  }
  if (Array.isArray(contexts)) {
    return { strict: false, contexts };
  }
  const message = `turn off up to date in the ${name} of ${repo}: GitHub did not ` +
    "return its required checks; init does not write it, since that could clear them; " +
    `change it at ${url}`;
  throw new WorkerError(502, "REPO_UNREADABLE", message);
}

/** The read-back's list of every source that requires status checks. */
export const upToDateResult = ({ sources, inherited }: UpToDate) => [
  ...sources.map((source) => ({
    source: "id" in source ? "repository ruleset" : "branch protection",
    name: source.name,
    strict: source.strict,
  })),
  ...inherited.map(({ name, type }) =>
    ({ source: `${type} ruleset`, name, strict: true })),
];
