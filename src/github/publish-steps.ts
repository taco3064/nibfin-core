// The judgments of publishing a Scope plan's Issues that Core's Scope stage and the
// Worker's `publish_plan` and `publish_apply` tools share (Proposal R3.1, R3.5,
// R14.18). It has no transport, so both can load it: Core reads and writes with
// Octokit, the Worker with fetch.
import { nibfinLabels } from "./labels.ts";

/** A planned Issue as far as its dependencies go; other targets are not planned. */
export interface Dependent {
  key: string;
  blockedBy: readonly string[];
}

/** The keys of one cycle among the entries, its first key repeated at the end. */
export function blockedByCycle(entries: readonly Dependent[]): string[] | undefined {
  const byKey = new Map(entries.map((entry) => [entry.key, entry]));
  const done = new Set<string>();
  const visit = (entry: Dependent, path: readonly string[]): string[] | undefined => {
    const { key } = entry;
    if (path.includes(key)) {
      return [...path.slice(path.indexOf(key)), key];
    }
    if (done.has(key)) {
      return undefined;
    }
    for (const target of entry.blockedBy) {
      const blocker = byKey.get(target);
      const cycle = blocker === undefined ? undefined : visit(blocker, [...path, key]);
      if (cycle !== undefined) {
        return cycle;
      }
    }
    done.add(key);
    return undefined;
  };
  for (const entry of entries) {
    const cycle = visit(entry, []);
    if (cycle !== undefined) {
      return cycle;
    }
  }
  return undefined;
}

/**
 * The keys with every blocker before what it blocks, otherwise in the entries' order.
 * The entries must have no cycle.
 */
export function dependencyOrder(entries: readonly Dependent[]): string[] {
  const keys = new Set(entries.map((entry) => entry.key));
  const placed = new Set<string>();
  while (placed.size < keys.size) {
    const next = entries.find(({ key, blockedBy }) => !placed.has(key) &&
      blockedBy.every((target) => !keys.has(target) || placed.has(target)))!;
    placed.add(next.key);
  }
  return [...placed];
}

const sameText = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** The logins of `wanted` that `readBack` lacks, matched without case. */
export function unassigned(
  wanted: readonly string[],
  readBack: readonly string[],
): string[] {
  return wanted.filter((login) => !readBack.some((found) => sameText(found, login)));
}

/** An Issue as it was planned, and as it reads. */
export interface IssueText {
  title: string;
  body: string;
  /** Left out when the creation planned no Assignee. */
  assignees?: readonly string[];
}

/**
 * Whether a created Issue read back with something else than planned: its title, its
 * exact body, the open state, or a planned Assignee.
 */
export function createdMismatch(
  readBack: IssueText & { state: string },
  planned: IssueText,
): boolean {
  return readBack.title !== planned.title || readBack.body !== planned.body ||
    readBack.state !== "open" ||
    unassigned(planned.assignees ?? [], readBack.assignees ?? []).length > 0;
}

/**
 * Why a native Blocked by does not read back in both directions, by the URLs of the
 * blocked Issue's Blocked by and of the blocker's blocking list. Without
 * `blockingUrls`, that list is not read yet and only the first direction is judged.
 */
export function edgeMismatch(
  blockedByUrls: readonly string[],
  blockingUrls: readonly string[] | undefined,
  blocked: string,
  blocker: string,
): string | undefined {
  if (!blockedByUrls.some((url) => sameText(url, blocker))) {
    return "The Blocked by list lacks the blocker";
  }
  return blockingUrls === undefined || blockingUrls.some((url) => sameText(url, blocked))
    ? undefined
    : "The blocker's blocking list lacks the Issue";
}

/** Whether the labels an Issue reads back with lack `scope`. */
export function scopeMissing(labels: readonly string[]): boolean {
  return !labels.includes(nibfinLabels.scope);
}

/** Each repository with each login, which all must be assignable. */
export function assignablePairs(
  repositories: readonly string[],
  logins: readonly string[],
): Array<{ repository: string; login: string }> {
  return repositories.flatMap((repository) =>
    logins.map((login) => ({ repository, login })));
}

export function notAssignable(login: string, repository: string): string {
  return `${login} cannot be assigned in ${repository}.`;
}

/** The sections every Issue body has (the Scope skill's "Issue body"). */
export const requiredSections = [
  "Outcome and ownership",
  "Boundaries and feasibility",
  "Inputs",
  "Expected outcome",
  "Estimate and disclosure",
] as const;

/** The sections the body of a manual Issue, which a person does, has. */
export const manualSections = [
  "What to do",
  "Why a person",
  "When done",
] as const;

/** The `sections` no Markdown `#` heading of `body` names, ignoring case. */
export function missingSections(
  body: string,
  sections: readonly string[] = requiredSections,
): string[] {
  const headings = new Set(body.split("\n").flatMap((line) => {
    const found = /^ {0,3}#{1,6}[ \t]+(.*)$/.exec(line.trimEnd());
    return found === null
      ? []
      : [found[1].replace(/[ \t]+#+$/, "").toLowerCase()];
  }));
  return sections.filter((name) => !headings.has(name.toLowerCase()));
}

/** The line a published Issue is found again by (Proposal R14.18). */
export function planLine(id: string): string {
  return `Plan: ${id}`;
}

/** The plan id of the body's last line that is exactly `Plan: <id>`. */
export function planIdOf(body: string): string | undefined {
  return [...body.matchAll(/^Plan: ([A-Za-z0-9._-]+)\r?$/gm)].at(-1)?.[1];
}
