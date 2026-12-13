// The manifest of a plan made in chat, as `publish_plan` and `publish_apply` take it
// (Proposal R14.18). Only its structure is checked here, and every problem is
// collected, so one answer names them all.
import { blockedByCycle, dependencyOrder } from "../github/publish-steps.ts";
import { record } from "./github.ts";

export interface PlannedIssue {
  key: string;
  repository: string;
  title: string;
  body: string;
  assignees: string[];
  /**
   * Work only a person can do: the Issue is created and linked like the others but
   * never gets `scope`, and its body has the manual headings.
   */
  manual?: true;
}

export interface Edge {
  blocked: string;
  /** A planned key, or an existing Issue as `owner/repo#n`. */
  blocked_by: string;
}

export interface Manifest {
  plan: string;
  conclusion: string;
  issues: PlannedIssue[];
  edges: Edge[];
}

/**
 * The most of each a manifest may hold. With these, the first attempt of every read
 * that checks a manifest, and one write after them, fit in the 50 subrequests of one
 * invocation, and its searches stay under GitHub's 30 a minute.
 */
export const maxIssues = 10;
export const maxRepositories = 3;
/** Pairs of a repository and an Assignee. */
export const maxAssignees = 6;
export const maxBlockers = 4;
/**
 * How many numbers in a row must answer 404, past the newest number in use, before no
 * later Issue is taken to exist. One 404 does not prove that: a number in use can answer
 * it too.
 */
export const newestGap = 2;
/**
 * The most numbers read one by one in each repository, past its newest listed one. A
 * first preview costs one listing page, `newestGap` such reads and one search per
 * repository. Each Issue of the plan read this way needs no search for its title, and at
 * most one read of its dependencies; only other Issues and pull requests that the
 * listing does not show yet cost more, up to this many.
 */
export const newestReads = 20;

const planPattern = /^[A-Za-z0-9._-]{1,64}$/;
const keyPattern = /^[A-Za-z0-9_-]{1,40}$/;
const repositoryPattern = /^[A-Za-z0-9-]+\/(?!\.+$)[A-Za-z0-9._-]+$/;
const loginPattern = /^[A-Za-z0-9-]{1,39}$/;
const reference = /^([A-Za-z0-9-]+\/(?!\.+#)[A-Za-z0-9._-]+)#([1-9]\d{0,9})$/;
const placeholder = /\{\{([A-Za-z0-9_-]{1,40})\}\}/g;
const maxTitle = 200;

/** The repository and number of an existing Issue's `owner/repo#n`, if it is one. */
export function parseReference(
  value: string,
): { repository: string; number: number } | undefined {
  const found = reference.exec(value);
  return found === null
    ? undefined
    : { repository: found[1], number: Number(found[2]) };
}

/** `body` with each `{{key}}` of `references` replaced by the Issue it names. */
export function withReferences(
  body: string,
  references: ReadonlyMap<string, string>,
): string {
  return body.replace(placeholder, (all, key: string) => references.get(key) ?? all);
}

const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

const text = (value: unknown, pattern?: RegExp): string =>
  typeof value === "string" && (pattern?.test(value) ?? true) ? value : "";

function parseIssue(value: unknown, at: number, reasons: string[]): PlannedIssue {
  const entry = record(value);
  const key = text(entry.key, keyPattern);
  const where = key === "" ? `issues[${at}]` : `issue ${key}`;
  const repository = text(entry.repository, repositoryPattern);
  const title = text(entry.title);
  const body = text(entry.body).replace(/\r\n/g, "\n").trimEnd();
  const assignees = list(entry.assignees).map((login) => text(login, loginPattern));
  const problems = [
    key === "" && "key must be 1 to 40 letters, digits, _ or -",
    repository === "" && "repository must be owner/repo",
    (title.trim() !== title || title === "" || title.length > maxTitle ||
      /[\r\n]/.test(title)) &&
      `title must be one trimmed line of at most ${maxTitle} characters`,
    body === "" && "body must be non-empty text",
    /^\s*Plan:/m.test(body) && "body must not have a `Plan:` line",
    (assignees.length === 0 || assignees.includes("")) &&
      "assignees must be one or more GitHub logins",
    entry.manual !== undefined && typeof entry.manual !== "boolean" &&
      "manual must be true or false",
  ];
  reasons.push(...problems.filter((found) => found !== false)
    .map((problem) => `${where}: ${problem}`));
  return {
    key,
    repository,
    title,
    body,
    assignees: [...new Set(assignees)],
    // Left out unless true, so a manifest without it keeps its hash.
    ...(entry.manual === true ? { manual: true as const } : {}),
  };
}

function parseEdge(
  value: unknown,
  at: number,
  keys: ReadonlySet<string>,
  reasons: string[],
): Edge {
  const entry = record(value);
  const blocked = text(entry.blocked);
  const blockedBy = text(entry.blocked_by);
  if (!keys.has(blocked)) {
    reasons.push(`edges[${at}]: blocked must be a key of issues`);
  }
  if (!keys.has(blockedBy) && parseReference(blockedBy) === undefined) {
    reasons.push(`edges[${at}]: blocked_by must be a key of issues or owner/repo#n`);
  }
  return { blocked, blocked_by: blockedBy };
}

/** The entries and their blockers, for the cycle walk and the order. */
export const dependents = ({ issues, edges }: Manifest) => issues.map(({ key }) => ({
  key,
  blockedBy: edges.filter((edge) => edge.blocked === key)
    .map((edge) => edge.blocked_by),
}));

/** The problems of more entries than one invocation can check. */
function overCaps({ issues, edges }: Manifest): string[] {
  const repositories = issues.map((issue) => issue.repository.toLowerCase());
  const assignees = issues.flatMap((issue, at) =>
    issue.assignees.map((login) => `${repositories[at]} ${login.toLowerCase()}`));
  const blockers = edges.map((edge) => edge.blocked_by.toLowerCase())
    .filter((target) => target.includes("#"));
  const counts: Array<[number, number, string]> = [
    [issues.length, maxIssues, "Issues"],
    [new Set(repositories).size, maxRepositories, "repositories"],
    [new Set(assignees).size, maxAssignees, "repository and Assignee pairs"],
    [new Set(blockers).size, maxBlockers, "existing blockers"],
  ];
  return counts.filter(([count, most]) => count > most).map(([count, most, what]) =>
    `${count} ${what}, more than ${most}: split the work into separate plans`);
}

/** A body may only name an Issue that exists by the time its own is created. */
function laterReferences(manifest: Manifest): string[] {
  const entries = dependents(manifest);
  if (blockedByCycle(entries) !== undefined) {
    return [];
  }
  const order = dependencyOrder(entries);
  return manifest.issues.flatMap(({ key, body }) =>
    [...body.matchAll(placeholder)]
      .map((found) => found[1])
      .filter((named) => order.indexOf(named) >= order.indexOf(key))
      .map((named) => `issue ${key}: {{${named}}} is not created before it`));
}

export function parseManifest(
  value: unknown,
): { manifest: Manifest } | { reasons: string[] } {
  const found = record(value);
  const reasons: string[] = [];
  const plan = text(found.plan, planPattern);
  const conclusion = text(found.conclusion);
  if (plan === "") {
    reasons.push("plan must be 1 to 64 letters, digits, ., _ or -");
  }
  if (conclusion.trim() === "") {
    reasons.push("conclusion must be the plan conclusion shown to the user");
  }
  if (list(found.issues).length === 0) {
    reasons.push("issues must list at least one Issue");
  }
  if (found.edges !== undefined && !Array.isArray(found.edges)) {
    reasons.push("edges must be a list");
  }
  const issues = list(found.issues)
    .map((issue, at) => parseIssue(issue, at, reasons));
  const keys = new Set(issues.map((issue) => issue.key).filter((key) => key !== ""));
  const edges = list(found.edges)
    .map((edge, at) => parseEdge(edge, at, keys, reasons));
  const seen = new Set<string>();
  const titles = new Set<string>();
  for (const { key, repository, title } of issues) {
    if (key !== "" && seen.has(key)) {
      reasons.push(`key ${key} is duplicated`);
    }
    seen.add(key);
    const named = `${repository.toLowerCase()}\n${title}`;
    if (title !== "" && titles.has(named)) {
      reasons.push(`The title "${title}" is planned twice in ${repository}`);
    }
    titles.add(named);
  }
  const unique = [...new Map(edges.map((edge) =>
    [`${edge.blocked}\n${edge.blocked_by.toLowerCase()}`, edge])).values()];
  const manifest = { plan, conclusion, issues, edges: unique };
  reasons.push(...overCaps(manifest));
  if (reasons.length === 0) {
    reasons.push(...laterReferences(manifest));
  }
  return reasons.length === 0 ? { manifest } : { reasons };
}
