// The protection `init` makes sure the default branch has, in one repository ruleset
// (R5.76): a pull request before merging, with stale approvals dismissed on push and
// every conversation resolved, no force push and no deletion; and, in a repository whose
// delivery waits for PR CI, its CI jobs as required status checks. A part counts as
// present when any active rule on the branch provides it, inherited ones included.
// `init` does not guess CI job names (R5.77): without a job that has run on a pull
// request it adds no check. Checks already required stay.
import { configFileName } from "../config/file-name.ts";
import type { Step } from "./init.ts";

/** The name of the ruleset `init` creates. */
export const rulesetName = "Nibfin protected default branch";

const prRule = "pull_request";
const checksRule = "required_status_checks";
const noForceRule = "non_fast_forward";
const deletionRule = "deletion";
const staleParam = "dismiss_stale_reviews_on_push";
const threadParam = "required_review_thread_resolution";

/** A rule of a ruleset as GitHub returns it, kept whole so a write sends it back. */
export type Rule = Record<string, unknown>;

export interface Check {
  context: string;
  integration_id?: number;
}

/** The active rules on a branch, summed up. */
export interface Effective {
  pullRequest: boolean;
  stale: boolean;
  thread: boolean;
  noForce: boolean;
  deletion: boolean;
  /** The status checks already required. */
  contexts: string[];
  /** The types of the rules, each once. */
  types: string[];
}

/** The parts of the wanted protection no active rule provides. */
export interface Missing {
  /** There is no pull request rule at all. */
  pullRequest: boolean;
  /** Settings of the pull request rules there are. */
  stale: boolean;
  thread: boolean;
  checks: Check[];
  noForce: boolean;
  deletion: boolean;
}

const object = (value: unknown) =>
  (typeof value === "object" && value !== null ? value : {}) as Record<string, unknown>;

const entries = (value: unknown) =>
  (Array.isArray(value) ? value : []).map(object);

const given = (value: unknown) => value !== undefined && value !== null;

export function summarize(rules: readonly Rule[]): Effective {
  const found: Effective = {
    pullRequest: false, stale: false, thread: false, noForce: false, deletion: false,
    contexts: [], types: [],
  };
  for (const rule of rules) {
    const type = String(rule.type);
    const parameters = object(rule.parameters);
    if (!found.types.includes(type)) {
      found.types.push(type);
    }
    if (type === prRule) {
      found.pullRequest = true;
      found.stale ||= parameters[staleParam] === true;
      found.thread ||= parameters[threadParam] === true;
    } else if (type === checksRule) {
      for (const { context } of entries(parameters[checksRule])) {
        if (typeof context === "string" && !found.contexts.includes(context)) {
          found.contexts.push(context);
        }
      }
    }
    found.noForce ||= type === noForceRule;
    found.deletion ||= type === deletionRule;
  }
  return found;
}

/** What `have` lacks of the protection with `checks` as the status checks. */
export function missingOf(have: Effective, checks: readonly Check[]): Missing {
  const { pullRequest, stale, thread, noForce, deletion, contexts } = have;
  return {
    pullRequest: !pullRequest,
    stale: pullRequest && !stale,
    thread: pullRequest && !thread,
    checks: checks.filter(({ context }) => !contexts.includes(context)),
    noForce: !noForce,
    deletion: !deletion,
  };
}

/** Nothing to add: for a write that only changes what is there. */
export const noneMissing: Missing = {
  pullRequest: false, stale: false, thread: false, checks: [], noForce: false,
  deletion: false,
};

export const nothingMissing = (missing: Missing) =>
  Object.values(missing).every((part) =>
    (Array.isArray(part) ? part.length === 0 : part === false));

/** A rule of `type` with the parameters of Nibfin's own rulesets. */
function newRule(type: string, checks: readonly Check[] = []): Rule {
  if (type === prRule) {
    const parameters = {
      required_approving_review_count: 0,
      [staleParam]: true,
      require_code_owner_review: false,
      require_last_push_approval: false,
      [threadParam]: true,
      // The repository's own merge setting decides the method.
      allowed_merge_methods: ["merge", "squash", "rebase"],
    };
    return { type, parameters };
  }
  if (type === checksRule) {
    const parameters = {
      strict_required_status_checks_policy: false,
      do_not_enforce_on_create: false,
      [checksRule]: [...checks],
    };
    return { type, parameters };
  }
  return { type };
}

/**
 * `rules` with `missing` added: a setting into the existing rule of its type, a check
 * into the existing status check rule, and a rule of a type `rules` lacks at the end.
 * Everything else is kept.
 */
export function complete(rules: readonly Rule[], missing: Missing): Rule[] {
  const out = [...rules];
  const change = (type: string, changed: (parameters: Rule) => Rule) => {
    const at = out.findIndex((rule) => rule.type === type);
    if (at >= 0) {
      out[at] = { ...out[at], parameters: changed(object(out[at].parameters)) };
    }
    return at >= 0;
  };
  const { pullRequest, stale, thread, checks, noForce, deletion } = missing;
  if (pullRequest || stale || thread) {
    const found = change(prRule, (parameters) => ({
      ...parameters,
      ...(pullRequest || stale ? { [staleParam]: true } : {}),
      ...(pullRequest || thread ? { [threadParam]: true } : {}),
    }));
    if (!found) {
      out.push(newRule(prRule));
    }
  }
  if (checks.length > 0) {
    const found = change(checksRule, (parameters) => {
      const have = entries(parameters[checksRule]);
      const added = checks.filter(
        ({ context }) => !have.some((check) => check.context === context));
      return { ...parameters, [checksRule]: [...have, ...added] };
    });
    if (!found) {
      out.push(newRule(checksRule, checks));
    }
  }
  const bare = [[noForceRule, noForce], [deletionRule, deletion]] as const;
  for (const [type, lacks] of bare) {
    if (lacks && !out.some((rule) => rule.type === type)) {
      out.push(newRule(type));
    }
  }
  return out;
}

/** The body of a new ruleset on the default branch that provides `missing`. */
export const newRuleset = (missing: Missing) => ({
  name: rulesetName,
  target: "branch",
  enforcement: "active",
  bypass_actors: [],
  conditions: { ref_name: { include: ["~DEFAULT_BRANCH"], exclude: [] } },
  rules: complete([], missing),
});

/**
 * The `PUT` body that writes `ruleset` back with `missing` added: every writable field
 * as read, read-only ones left out. A ruleset GitHub did not return in full gives the
 * reason as text instead, since writing it could reset what is missing.
 */
export function completedRuleset(
  ruleset: Record<string, unknown>,
  missing: Missing,
): Record<string, unknown> | string {
  const body: Record<string, unknown> = {};
  for (const field of ["name", "target", "enforcement", "bypass_actors", "rules"]) {
    if (!given(ruleset[field])) {
      return `GitHub did not return its ${field}`;
    }
    body[field] = ruleset[field];
  }
  if (given(ruleset.conditions)) {
    body.conditions = ruleset.conditions;
  }
  if (!Array.isArray(ruleset.rules)) {
    return "its rules are not a list";
  }
  const rules = entries(ruleset.rules);
  const unread = rules.some((rule) =>
    rule.type === checksRule && !given(object(rule.parameters)[checksRule]));
  if (unread) {
    return `GitHub did not return the checks of its ${checksRule} rule`;
  }
  body.rules = complete(rules, missing);
  return body;
}

/** The repository rulesets that apply to the branch, the lowest id first. */
export function repositoryRulesets(rules: readonly Rule[]): number[] {
  const ids = rules.flatMap(({ ruleset_source_type: source, ruleset_id: id }) =>
    (source === "Repository" && typeof id === "number" && id !== 0 ? [id] : []));
  return [...new Set(ids)].sort((a, b) => a - b);
}

/** The settings page GitHub names for a ruleset, or `fallback`. */
export function rulesetUrl(ruleset: Record<string, unknown>, fallback: string): string {
  const { href } = object(object(ruleset._links).html);
  return typeof href === "string" && href !== "" ? href : fallback;
}

/** What planning read of the default branch's protection. */
export interface RulesetReading {
  /** The repository's plan has no rulesets (R5.78). */
  noPlan: boolean;
  have: Effective;
  missing: Missing;
  /** The repository's delivery does not wait for PR CI, so no check is added. */
  afterMerge: boolean;
  /** The CI jobs found to require. */
  found: Check[];
  /** The default branch, whose settings file decides the delivery mode. */
  branch: string;
  /** The repository ruleset that gets the missing parts; without one, a new one. */
  target?: { id: number; data: Record<string, unknown> };
  name: string;
  url: string;
}

/**
 * How to run init again, right for both callers: a chat calls the init tool, and a
 * terminal needs -R because the bare command only works inside a clone.
 */
export const initAgain = (repo: string) =>
  `run init again (the init tool in a chat, or gh nibfin init -R ${repo} in a terminal)`;

export const noPlanNote = (repo: string) =>
  `the plan of the private repository ${repo} has no rulesets (GitHub answers 403), ` +
  "so init creates no ruleset and no branch protection, and Nibfin reviews and merges " +
  "without waiting for CI; upgrade the plan or make the repository public, then " +
  initAgain(repo);

const noPlanConfirm =
  "not created: the plan does not support rulesets, no classic branch protection used";

export const rulesetIds = {
  pullRequest: "ruleset:pull-request",
  stale: "ruleset:stale-approvals",
  thread: "ruleset:conversations",
  checks: "ruleset:status-checks",
  noForce: "ruleset:force-push",
  deletion: "ruleset:deletion",
  unavailable: "ruleset:unavailable",
};

/** Neither CI found a job nor does the branch require a check already. */
export const noCi = ({ afterMerge, found, have }: RulesetReading) =>
  !afterMerge && found.length === 0 && have.contexts.length === 0;

/** The step of the required status checks, the one rule that depends on the mode. */
function checksStep(reading: RulesetReading, where: string): Step {
  const { have, missing, found, name, url, branch, afterMerge } = reading;
  const step = { id: rulesetIds.checks, target: `ruleset ${name}` };
  const unchanged = (action: string, detail: string, state: string): Step =>
    ({ ...step, action, detail, current: state, next: state, noChange: true });
  const required = have.contexts.length > 0;
  if (afterMerge) {
    const then = required
      ? "those already required are kept as they are"
      : "merges do not wait for PR CI";
    return unchanged(
      "no required status check added (after-merge mode)",
      `the repository uses after-merge delivery (no "waitForCi": true in ` +
        `${configFileName} on ${branch}), so init adds no required status check; ` +
        then,
      required ? "present" : "not set");
  }
  if (noCi(reading)) {
    return unchanged(
      "no required status check",
      "no CI job was found, so none is added; set the required status check yourself " +
        `at ${url}`,
      "not set");
  }
  const contexts = [...new Set([...have.contexts, ...found.map((c) => c.context)])];
  const action = `require status check ${contexts.join(", ")}`;
  const added = missing.checks.map((check) => check.context);
  if (added.length === 0) {
    return unchanged(action, "", "present");
  }
  const detail = added.length < contexts.length
    ? `add ${added.join(", ")}; ${where}`
    : where;
  return { ...step, action, detail, current: "absent", next: "present", noChange: false };
}

/**
 * One step per wanted rule in a fixed order, or the single step that says a plan
 * without rulesets gets none.
 */
export function rulesetSteps(reading: RulesetReading): Step[] {
  const { noPlan, missing, target, name } = reading;
  if (noPlan) {
    return [{
      id: rulesetIds.unavailable,
      action: "no ruleset created",
      target: "default branch",
      detail: "the plan of this repository does not support rulesets (GitHub answers " +
        "403); no classic branch protection is used instead",
      current: "not supported",
      next: "not supported",
      noChange: true,
    }];
  }
  const where = target === undefined
    ? "created as a new ruleset"
    : "added to the existing ruleset";
  const rule = (id: string, action: string, lacks: boolean): Step => ({
    id,
    action,
    target: `ruleset ${name}`,
    detail: lacks ? where : "",
    current: lacks ? "absent" : "present",
    next: "present",
    noChange: !lacks,
  });
  const { pullRequest, stale, thread, noForce, deletion } = missing;
  return [
    rule(rulesetIds.pullRequest, "require pull request (0 approvals)", pullRequest),
    rule(rulesetIds.stale, "dismiss stale approvals on push", pullRequest || stale),
    rule(rulesetIds.thread, "require all conversations resolved", pullRequest || thread),
    checksStep(reading, where),
    rule(rulesetIds.noForce, "block force push", noForce),
    rule(rulesetIds.deletion, "block deletion", deletion),
  ];
}

/** How a ruleset step reads back. */
export function rulesetState({ id, current }: Step, reading: RulesetReading): string {
  if (id === rulesetIds.unavailable) {
    return noPlanConfirm;
  }
  if (id !== rulesetIds.checks) {
    return current;
  }
  if (reading.afterMerge) {
    return reading.have.contexts.length > 0
      ? "kept: after-merge mode, none added"
      : "not added: after-merge mode";
  }
  return noCi(reading)
    ? "not set: no CI job found, set the required status check yourself at " +
      reading.url
    : current;
}
