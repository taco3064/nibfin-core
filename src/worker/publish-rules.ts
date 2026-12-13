// Whether the rule ids the `Proposal rules:` lines of a manifest name are in the
// Proposal of the project of each Issue's repository (Proposal R3.74): what to ask the
// installation's object, and what its answer says. A Proposal that cannot be read
// refuses nothing: the answer then says which ids were not checked, and why.
import { readRulesLine, rulesLineProblem } from "../github/rules-line.ts";
import type { RuleState } from "./proposal/index.ts";
import type { PlannedIssue } from "./publish-manifest.ts";

/** Where a repository is: its App installation and its GitHub id. */
export interface RepositoryPlace {
  installation: number;
  id: number | undefined;
}

export interface RuleCheck {
  reasons: Array<{ code: string; message: string }>;
  notes: string[];
}

type Named = Array<{ entry: PlannedIssue; ids: string[] }>;

/** The entries whose well-formed line names ids, by their lowercase repository. */
function named(entries: readonly PlannedIssue[]): Map<string, Named> {
  const groups = new Map<string, Named>();
  for (const entry of entries) {
    const line = readRulesLine(entry.body);
    if (line.kind === "ok" && line.ids.length > 0) {
      const repository = entry.repository.toLowerCase();
      const group = groups.get(repository) ?? [];
      group.push({ entry, ids: line.ids });
      groups.set(repository, group);
    }
  }
  return groups;
}

/**
 * The ids to ask each installation about, repository by repository; `places` has each
 * repository that has the App, by its lowercase name.
 */
export function rulesAsked(
  entries: readonly PlannedIssue[],
  places: ReadonlyMap<string, RepositoryPlace>,
): Map<number, Array<{ repo: number; ids: string[] }>> {
  const asked = new Map<number, Array<{ repo: number; ids: string[] }>>();
  for (const [repository, group] of named(entries)) {
    const place = places.get(repository);
    if (place?.id !== undefined) {
      const ids = [...new Set(group.flatMap((item) => item.ids))];
      const repos = asked.get(place.installation) ?? [];
      repos.push({ repo: place.id, ids });
      asked.set(place.installation, repos);
    }
  }
  return asked;
}

/** Why the ids of a repository were not checked. */
function why(state: RuleState | undefined, repository: string): string {
  if (state !== undefined && "failed" in state) {
    return `the Proposal could not be read (${state.failed})`;
  }
  return state !== undefined && "unchecked" in state && state.unchecked === "version"
    ? `the project of ${repository} has no Proposal yet`
    : `${repository} belongs to no Nibfin project you can read`;
}

/** Judges the lines of `entries` by what was answered for each repository's id. */
export function checkRuleIds(
  entries: readonly PlannedIssue[],
  places: ReadonlyMap<string, RepositoryPlace>,
  states: ReadonlyMap<number, RuleState>,
): RuleCheck {
  const result: RuleCheck = { reasons: [], notes: [] };
  for (const [repository, group] of named(entries)) {
    const place = places.get(repository);
    // A repository without the App is refused already.
    if (place === undefined) {
      continue;
    }
    const state = states.get(place.id as number);
    if (state === undefined || !("rules" in state)) {
      const name = group[0].entry.repository;
      const keys = group.map(({ entry }) => entry.key).join(", ");
      result.notes.push(`Proposal rule ids of ${keys} in ${name} were not ` +
        `checked: ${why(state, name)}`);
      continue;
    }
    const known = new Map(state.rules.map(({ id, deleted }) => [id, { deleted }]));
    const proposal = `the Proposal (version ${state.version})`;
    for (const { entry } of group) {
      const problem = rulesLineProblem(entry.body, known, proposal);
      if (problem !== undefined) {
        const message = `${entry.key}: ${problem}`;
        result.reasons.push({ code: "RULE_UNKNOWN", message });
      }
    }
  }
  return result;
}
