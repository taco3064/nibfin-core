// The impact of a change to a Proposal on the repositories of its project: for every
// rule a batch adds, changes or deletes and every repository of the project, whether
// that repository must change and why (Proposal R14.36). The Worker judges only that
// every pair is answered once and that each entry is well formed, never whether a
// reason is right (R14.8). Nothing here reads storage or GitHub.
import { type Difference } from "./model.ts";
import { itemPage } from "./pages.ts";
import type { Project, ProjectRepo } from "./store.ts";

/** One answer: the rules and repositories it covers, and whether they must change. */
export interface ImpactEntry {
  rules: string[];
  /** The names of the project's repositories. */
  repos: string[];
  change: boolean;
  reason: string;
}

/**
 * The impact as a version stores it. `repos` holds each repository the entries name
 * once, with its GitHub id, which a rename keeps, and the name it had when written.
 */
export interface Impact {
  repos: ProjectRepo[];
  entries: ImpactEntry[];
}

/** Rules that have no answer yet for each of the repositories. */
export interface MissingGroup {
  rules: string[];
  repos: string[];
}

export interface Judgement {
  /** The rules of the batch: those it adds, changes or deletes. */
  rules: string[];
  /** The names of the project's repositories. */
  repos: string[];
  /** The entries as given, with the repository names written as the project has them. */
  given: unknown[];
  missing: MissingGroup[];
  problems: string[];
  complete: boolean;
}

/** The ids of the rules a difference adds, changes or deletes. */
export const changedRules = ({ added, changed, deleted }: Difference): string[] =>
  [...added, ...changed, ...deleted];

/**
 * Whether a write needs an impact: it is not the first version, the project has two or
 * more repositories and the batch adds, changes or deletes a rule.
 */
export const impactNeeded = (project: Project, difference: Difference): boolean =>
  project.latest > 0 && project.repos.length >= 2 &&
  changedRules(difference).length > 0;

const isStrings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

const pairKey = (rule: string, repo: number) => `${rule}\n${repo}`;

/** The text of a list of names for a message, as many as read well. */
const named = (names: readonly string[]) => names.join(", ");

/**
 * What `given` answers of the pairs of the batch's rules and the project's
 * repositories, what is missing and what is wrong with it.
 */
export function judgeImpact(
  given: unknown,
  difference: Difference,
  repos: readonly ProjectRepo[],
): Judgement {
  const rules = changedRules(difference);
  const known = new Set(rules);
  const byName = new Map(repos.map((repo) => [repo.name.toLowerCase(), repo]));
  const problems: string[] = [];
  const shown: unknown[] = [];
  const seen = new Set<string>();
  const repeated = new Set<string>();
  const entries = Array.isArray(given) ? given : [];
  if (given !== undefined && !Array.isArray(given)) {
    problems.push("the impact is a list of entries");
  }
  entries.forEach((entry: unknown, index) => {
    const at = `impact entry ${index + 1}`;
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      problems.push(`${at} is not an object`);
      shown.push(entry);
      return;
    }
    const item = entry as Record<string, unknown>;
    const wrong = [
      ...(isStrings(item.rules) ? [] : ["rules"]),
      ...(isStrings(item.repos) ? [] : ["repos"]),
      ...(typeof item.change === "boolean" ? [] : ["change"]),
      ...(typeof item.reason === "string" ? [] : ["reason"]),
    ];
    if (wrong.length > 0) {
      problems.push(`${at} has a missing or mistyped field: ${named(wrong)}`);
      shown.push(entry);
      return;
    }
    const names = item.repos as string[];
    const asked = item.rules as string[];
    const found = names.map((name) => byName.get(name.toLowerCase()));
    shown.push({ ...item, repos: names.map((name, i) => found[i]?.name ?? name) });
    if (asked.length === 0) {
      problems.push(`${at} names no rule`);
    }
    if (names.length === 0) {
      problems.push(`${at} names no repository`);
    }
    const outside = [...new Set(asked.filter((rule) => !known.has(rule)))];
    if (outside.length > 0) {
      problems.push(`${at} names ${named(outside)}, which the batch does not add, ` +
        "change or delete");
    }
    const strangers = [...new Set(names.filter((_, i) => found[i] === undefined))];
    if (strangers.length > 0) {
      problems.push(`${at} names ${named(strangers)}, not a repository of the project`);
    }
    if ((item.reason as string).trim() === "") {
      problems.push(`${at} has an empty reason`);
    }
    for (const rule of asked.filter((id) => known.has(id))) {
      for (const repo of found.flatMap((one) => one ?? [])) {
        const key = pairKey(rule, repo.id);
        if (seen.has(key) && !repeated.has(key)) {
          repeated.add(key);
          problems.push(`${rule} for ${repo.name} is answered more than once`);
        }
        seen.add(key);
      }
    }
  });
  // Rules that lack the same repositories are one group.
  const groups = new Map<string, MissingGroup>();
  for (const rule of rules) {
    const lacking = repos.filter(({ id }) => !seen.has(pairKey(rule, id)))
      .map(({ name }) => name);
    if (lacking.length > 0) {
      const key = lacking.join("\n");
      const group = groups.get(key) ?? { rules: [], repos: lacking };
      group.rules.push(rule);
      groups.set(key, group);
    }
  }
  const missing = [...groups.values()];
  return {
    rules,
    repos: repos.map(({ name }) => name),
    given: shown,
    missing,
    problems,
    complete: missing.length === 0 && problems.length === 0,
  };
}

/** The reasons a write with this judgement is refused: every problem and gap. */
export function refusals({ missing, problems }: Judgement): string[] {
  return [
    ...problems,
    ...missing.map(({ rules, repos }) =>
      `${named(rules)} ${rules.length === 1 ? "has" : "have"} no answer for ` +
      named(repos)),
  ];
}

/**
 * The impact to store, from a complete judgement: the repositories it names with their
 * GitHub ids, and its entries.
 */
export function impactOf(judgement: Judgement, repos: readonly ProjectRepo[]): Impact {
  const entries = judgement.given as ImpactEntry[];
  const used = new Set(entries.flatMap((entry) => entry.repos));
  return { repos: repos.filter(({ name }) => used.has(name)), entries };
}

/** One page of a stored impact's entries, with the repositories it names. */
export function impactPage(impact: Impact, version: number, start: number) {
  const { items, next } = itemPage(impact.entries, version, start);
  return { repos: impact.repos, entries: items, ...(next === undefined ? {} : { next }) };
}
