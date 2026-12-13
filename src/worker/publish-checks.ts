// The reads behind `publish_plan` and `publish_apply`, with the signed-in user's token:
// what of a manifest is already published, found by its `Plan: <id>` line, and the
// checks of the steps still left (Proposal R14.18). Nothing here writes, and nothing
// is kept between calls: GitHub holds the state (R1.11).
import { nibfinLabels } from "../github/labels.ts";
import {
  assignablePairs,
  blockedByCycle,
  createdMismatch,
  manualSections,
  missingSections,
  notAssignable,
  planIdOf,
  planLine,
  requiredSections,
} from "../github/publish-steps.ts";
import { rulesLineProblem } from "../github/rules-line.ts";
import { repoInstallation } from "./github-app.ts";
import { repoAccess } from "./github-user.ts";
import { record } from "./github.ts";
import { WorkerError } from "./http.ts";
import { askInstallation } from "./installation-object.ts";
import {
  dependents,
  type Edge,
  type Manifest,
  newestGap,
  newestReads,
  parseReference,
  type PlannedIssue,
  withReferences,
} from "./publish-manifest.ts";
import { newestIssues } from "./publish-newest.ts";
import {
  type GitHubIssue,
  issueOf,
  items,
  type Reader,
  readGitHub,
  repositoryPath,
} from "./publish-read.ts";
import { checkRuleIds, type RepositoryPlace } from "./publish-rules.ts";
import { OutOfRoom, subrequestLimit } from "./subrequests.ts";

/** A failed check. */
export interface Reason {
  code: string;
  message: string;
}

/** The Issues of one end of an Issue's native dependencies. */
export async function dependencies(
  reader: Reader,
  repository: string,
  number: number,
  end: "blocked_by" | "blocking",
): Promise<GitHubIssue[]> {
  const path = `${repositoryPath(repository)}/issues/${number}/dependencies/${end}` +
    "?per_page=100";
  return items((await readGitHub(reader, path)).data).map(issueOf);
}

async function search(reader: Reader, query: string) {
  const path = `/search/issues?q=${encodeURIComponent(query)}&per_page=100`;
  const answer = await readGitHub(reader, path);
  const { total_count: total, incomplete_results: cut, items: found } =
    record(answer.data);
  const complete = cut === false && Array.isArray(found) &&
    typeof total === "number" && total <= found.length;
  return { complete, issues: items(found).map(issueOf) };
}

/** `fall` when a read fails for another reason than the token or the room. */
async function unlessFailed<T>(read: () => Promise<T>, fall: T): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (error instanceof WorkerError && error.code === "GITHUB_UNAVAILABLE") {
      return fall;
    }
    throw error;
  }
}

/**
 * Every Issue of `repository` that has this plan's line or is the caller's own. A search
 * for the line finds those of others and older ones, but both it and GitHub's listing
 * may not show an Issue created moments ago, so the newest numbers are also read one by
 * one unless every planned Issue is already in sight. `complete` is false when a read
 * could not be finished, which says nothing about what is not there.
 */
export async function lookup(
  reader: Reader,
  repository: string,
  manifest: Manifest,
): Promise<{ issues: GitHubIssue[]; complete: boolean }> {
  const ofPlan = (issue: GitHubIssue) => planIdOf(issue.body) === manifest.plan;
  const wanted = manifest.issues.filter((entry) =>
    entry.repository.toLowerCase() === repository.toLowerCase());
  const query = `repo:${repository} is:issue in:body "${planLine(manifest.plan)}"`;
  const searched = await unlessFailed(
    () => search(reader, query), { complete: false, issues: [] });
  const union = new Map(searched.issues.filter(ofPlan)
    .map((issue) => [issue.number, issue]));
  const newest = await newestIssues(reader, repository, {
    gap: newestGap,
    reads: newestReads,
    enough: (page) => wanted.every((entry) => [...union.values(), ...page]
      .some((issue) => issue.title === entry.title && ofPlan(issue))),
  });
  // These are newer than search's index, so their copy of an Issue counts.
  for (const issue of newest.issues) {
    if (!issue.pull && (issue.userId === reader.user.id || ofPlan(issue))) {
      union.set(issue.number, issue);
    }
  }
  return {
    issues: [...union.values()],
    complete: newest.complete && searched.complete,
  };
}

/** What GitHub already holds of a manifest, and why the rest cannot be written. */
export interface Assessment {
  reasons: Reason[];
  /** The Issues that exist, by key. */
  found: Map<string, GitHubIssue>;
  /** The edges that already read in the blocked Issue's Blocked by. */
  present: Set<Edge>;
  /** The existing blockers of edges still to be added, by their reference. */
  blockers: Map<string, GitHubIssue>;
  /** What was checked so far, told when the reads did not fit. */
  checked: string[];
  /** What could not be checked, and why; it refuses nothing. */
  notes: string[];
}

export function emptyAssessment(): Assessment {
  return {
    reasons: [],
    found: new Map(),
    present: new Set(),
    blockers: new Map(),
    checked: [],
    notes: [],
  };
}

export const refOf = (repository: string, issue: GitHubIssue) =>
  `${repository}#${issue.number}`;

/** The `{{key}}` references of the Issues that exist. */
export function referencesOf(
  manifest: Manifest,
  found: ReadonlyMap<string, GitHubIssue>,
): Map<string, string> {
  return new Map(manifest.issues.flatMap(({ key, repository }) => {
    const issue = found.get(key);
    return issue === undefined ? [] : [[key, refOf(repository, issue)] as const];
  }));
}

/** The body an Issue is created with. */
export const finalBody = (
  { plan }: Manifest,
  entry: PlannedIssue,
  references: ReadonlyMap<string, string>,
) => `${withReferences(entry.body, references)}\n\n${planLine(plan)}`;

export const scoped = (issue: GitHubIssue | undefined) =>
  issue?.labels.includes(nibfinLabels.scope) === true;

/**
 * Whether the edge is still to be added. The edge of a scoped automatic Issue has read
 * back; a manual Issue never has `scope`, so only the edge itself counts for it.
 */
export const edgeLeft = (manifest: Manifest, state: Assessment, edge: Edge) =>
  !state.present.has(edge) &&
  (manifest.issues.find((entry) => entry.key === edge.blocked)?.manual === true ||
    !scoped(state.found.get(edge.blocked)));

/**
 * Whether nothing is left to write for the entry: an automatic Issue has `scope`; a
 * manual one exists and has every planned edge.
 */
export const entryDone = (
  manifest: Manifest,
  state: Assessment,
  entry: PlannedIssue,
) => entry.manual === true
  ? state.found.has(entry.key) && manifest.edges.every((edge) =>
    edge.blocked !== entry.key || state.present.has(edge))
  : scoped(state.found.get(entry.key));

/** The writes not yet seen in GitHub, in the order they are made. */
export function stepsLeft(
  manifest: Manifest,
  order: readonly string[],
  state: Assessment,
): string[] {
  const entries = order.map((key) =>
    manifest.issues.find((entry) => entry.key === key)!);
  return [
    ...entries.filter(({ key }) => !state.found.has(key))
      .map(({ key, repository }) => `create ${key} in ${repository}`),
    ...manifest.edges.filter((edge) => edgeLeft(manifest, state, edge))
      .map((edge) => `add Blocked by ${edge.blocked_by} to ${edge.blocked}`),
    ...entries.filter((entry) => entry.manual !== true &&
      !scoped(state.found.get(entry.key)))
      .map(({ key }) => `add scope to ${key}`),
  ];
}

/** Which Issue is which key; an Issue that cannot be told apart is a conflict. */
function judge(
  reader: Reader,
  manifest: Manifest,
  repository: string,
  issues: readonly GitHubIssue[],
  state: Assessment,
): void {
  const entries = manifest.issues.filter((entry) =>
    entry.repository.toLowerCase() === repository.toLowerCase());
  const conflict = (message: string) =>
    state.reasons.push({ code: "PLAN_CONFLICT", message });
  const taken = new Set<string>();
  for (const issue of issues) {
    const entry = entries.find((planned) => planned.title === issue.title);
    if (planIdOf(issue.body) !== manifest.plan) {
      if (entry !== undefined) {
        const named = `${entry.key}: your ${issue.url}`;
        conflict(`${named} has the title without this plan's line`);
      }
    } else if (issue.userId !== reader.user.id) {
      conflict(`${issue.url} was published under this plan id by another user`);
    } else if (entry === undefined) {
      conflict(`${issue.url} has the plan line and a title the manifest does not`);
    } else if (taken.has(entry.key)) {
      conflict(`${entry.key}: ${state.found.get(entry.key)?.url} and ${issue.url} ` +
        "are both published for it");
    } else {
      taken.add(entry.key);
      state.found.set(entry.key, issue);
    }
  }
}

/**
 * The user can write to each repository, and registered it (Proposal R5.50). Returns
 * the lowercase names of those the user cannot write to, about which nothing else is
 * asked, and where each other repository with the App is.
 */
async function checkRepositories(
  reader: Reader,
  repositories: readonly string[],
  state: Assessment,
): Promise<{ unwritable: Set<string>; places: Map<string, RepositoryPlace> }> {
  const places = new Map<string, RepositoryPlace>();
  const registered = new Map<number, Set<string>>();
  const unwritable = new Set<string>();
  for (const repository of repositories) {
    const access = await repoAccess(reader.deps, reader.token, repository);
    if (access?.writable !== true) {
      const message = `Write access to ${repository} is required`;
      state.reasons.push({ code: "REPO_WRITE_REQUIRED", message });
      unwritable.add(repository.toLowerCase());
      continue;
    }
    const { status, id } =
      await repoInstallation(reader.deps, reader.app, repository);
    if (status !== 404 && typeof id === "number") {
      const place = { installation: id, id: access.id };
      places.set(repository.toLowerCase(), place);
    }
    if (status !== 404 && typeof id === "number" && !registered.has(id)) {
      // The object's own call is a subrequest of this invocation too.
      if (reader.count.used >= subrequestLimit) {
        throw new OutOfRoom();
      }
      reader.count.used += 1;
      const { env, origin, token } = reader;
      const answer = await askInstallation(env, origin, id, token, "/repos");
      const { repos } = answer as { repos: Array<{ repo: string }> };
      registered.set(id, new Set(repos.map(({ repo }) => repo.toLowerCase())));
    }
    if (registered.get(id as number)?.has(repository.toLowerCase()) !== true) {
      const message = `${repository} is not one of your registered repositories; ` +
        "run `init` for it first";
      state.reasons.push({ code: "REPO_NOT_REGISTERED", message });
    }
  }
  return { unwritable, places };
}

/**
 * Whether a blocker is open work that will be delivered (the Scope skill, R3.77): an
 * open Issue with an Assignee and neither `pending` nor `pause`, that is either
 * automatic (has `scope`) or a manual Issue (no `scope`, and not an unprocessed
 * `request`).
 */
const inDelivery = (issue: GitHubIssue) =>
  !issue.pull && issue.state === "open" &&
  (scoped(issue) || !issue.labels.includes(nibfinLabels.request)) &&
  issue.assignees.length > 0 &&
  !issue.labels.includes(nibfinLabels.pending) &&
  !issue.labels.includes(nibfinLabels.pause);

/** Whether an existing blocker is a manual Issue in delivery: no `scope` (R3.77). */
export const existingManual = (issue: GitHubIssue) =>
  inDelivery(issue) && !scoped(issue);

async function checkBlocker(
  reader: Reader,
  reference: string,
  state: Assessment,
): Promise<void> {
  const { repository, number } = parseReference(reference)!;
  const path = `${repositoryPath(repository)}/issues/${number}`;
  const answer = await readGitHub(reader, path, true);
  const refuse = (why: string) => state.reasons.push(
    { code: "BLOCKER_NOT_IN_DELIVERY", message: `${reference} ${why}` });
  const issue = issueOf(answer.data);
  if (answer.status === 404 || !inDelivery(issue)) {
    refuse("is not an open Issue in delivery");
    return;
  }
  const upstream = await dependencies(reader, repository, number, "blocked_by");
  const outside = upstream.find((found) =>
    found.state === "open" && !inDelivery(found));
  if (outside !== undefined) {
    refuse(`is itself blocked by ${outside.url}, which is not in delivery`);
    return;
  }
  state.blockers.set(reference, issue);
}

/** No Issue of the title that someone still means to keep (the Scope skill). */
async function checkDuplicate(
  reader: Reader,
  manifest: Manifest,
  { key, repository, title }: PlannedIssue,
  state: Assessment,
): Promise<void> {
  const quoted = title.replace(/["\\]/g, " ");
  const query = `repo:${repository} is:issue in:title "${quoted}"`;
  const found = await unlessFailed(
    () => search(reader, query), { complete: false, issues: [] });
  if (!found.complete) {
    const message = `${key}: the search for the same title did not complete`;
    state.reasons.push({ code: "PLAN_LOOKUP_INCOMPLETE", message });
  }
  for (const issue of found.issues) {
    const discarded = issue.state === "closed" &&
      ["not_planned", "duplicate"].includes(issue.stateReason);
    if (issue.title === title && !discarded &&
      planIdOf(issue.body) !== manifest.plan) {
      const message = `${key}: ${issue.url} already has the title`;
      state.reasons.push({ code: "DUPLICATE_ISSUE", message });
    }
  }
}

/** The Issues that exist are still as published, as far as more is written. */
function checkPublished(
  manifest: Manifest,
  order: readonly string[],
  state: Assessment,
): void {
  if (stepsLeft(manifest, order, state).length === 0) {
    return;
  }
  const references = referencesOf(manifest, state.found);
  for (const entry of manifest.issues) {
    const issue = state.found.get(entry.key);
    // A person acts on a manual Issue: closing or editing it is not a conflict.
    if (issue === undefined || entry.manual === true) {
      continue;
    }
    if (issue.state !== "open") {
      const message = `${entry.key}: ${issue.url} was closed`;
      state.reasons.push({ code: "PLAN_ISSUE_CLOSED", message });
    } else if (!scoped(issue) && createdMismatch(issue,
      { ...entry, body: finalBody(manifest, entry, references) })) {
      const message = `${entry.key}: ${issue.url} no longer has the planned ` +
        "title, body and Assignees";
      state.reasons.push({ code: "PLAN_CONFLICT", message });
    }
  }
}

/**
 * Fills `state` with what is published and every failed check of what is left. Before
 * the first Issue exists that is every check. Throws `OutOfRoom` when the reads do not
 * fit, leaving in `state` what was checked.
 */
export async function assess(
  reader: Reader,
  manifest: Manifest,
  order: readonly string[],
  state: Assessment,
): Promise<void> {
  const repositories = [...new Map(manifest.issues.map((entry) =>
    [entry.repository.toLowerCase(), entry.repository])).values()];
  for (const repository of repositories) {
    const { issues, complete } = await lookup(reader, repository, manifest);
    if (!complete) {
      const message = `The Issues of this plan in ${repository} could not all be read`;
      state.reasons.push({ code: "PLAN_LOOKUP_INCOMPLETE", message });
    }
    judge(reader, manifest, repository, issues, state);
  }
  state.checked.push("plan id");
  const missing = manifest.issues.filter(({ key }) => !state.found.has(key));
  const cycle = blockedByCycle(dependents(manifest));
  if (cycle !== undefined) {
    const message = `blockedBy has a cycle: ${cycle.join(" -> ")}`;
    state.reasons.push({ code: "CYCLE", message });
  }
  for (const { key, body, manual } of missing) {
    const sections = manual === true ? manualSections : requiredSections;
    for (const section of missingSections(body, sections)) {
      const message = `${key}: the body lacks the section "${section}"`;
      state.reasons.push({ code: "SECTION_MISSING", message });
    }
    const problem = manual === true ? undefined : rulesLineProblem(body);
    if (problem !== undefined) {
      const message = `${key}: ${problem}`;
      state.reasons.push({ code: "RULES_LINE_INVALID", message });
    }
  }
  // Which edges exist decides whether a manual Issue is done, so they are read first.
  const reading = manifest.issues.filter((entry) =>
    entry.manual === true || !scoped(state.found.get(entry.key)));
  for (const entry of reading) {
    const issue = state.found.get(entry.key);
    const edges = manifest.edges.filter((edge) => edge.blocked === entry.key);
    if (issue === undefined || edges.length === 0) {
      continue;
    }
    const urls = new Set((await dependencies(
      reader, entry.repository, issue.number, "blocked_by"))
      .map((found) => found.url.toLowerCase()));
    for (const edge of edges) {
      const reference = parseReference(edge.blocked_by);
      const url = reference === undefined
        ? state.found.get(edge.blocked_by)?.url
        : `https://github.com/${reference.repository}/issues/${reference.number}`;
      if (url !== undefined && urls.has(url.toLowerCase())) {
        state.present.add(edge);
      }
    }
  }
  const targets = new Set(manifest.issues
    .filter((entry) => !entryDone(manifest, state, entry))
    .map((entry) => entry.repository.toLowerCase()));
  const { unwritable, places } = await checkRepositories(reader,
    repositories.filter((name) => targets.has(name.toLowerCase())), state);
  state.checked.push("repositories");
  const rules = await checkRuleIds(reader, missing.filter((entry) =>
    entry.manual !== true && !unwritable.has(entry.repository.toLowerCase())), places);
  state.reasons.push(...rules.reasons);
  state.notes.push(...rules.notes);
  state.checked.push("proposal rules");
  const asked = new Set<string>();
  for (const entry of missing.filter((planned) =>
    !unwritable.has(planned.repository.toLowerCase()))) {
    for (const { repository, login } of
      assignablePairs([entry.repository], entry.assignees)) {
      const pair = `${repository}\n${login}`.toLowerCase();
      if (asked.has(pair)) {
        continue;
      }
      asked.add(pair);
      const path = `${repositoryPath(repository)}/assignees/` +
        encodeURIComponent(login);
      if ((await readGitHub(reader, path, true)).status === 404) {
        const message = notAssignable(login, repository);
        state.reasons.push({ code: "NOT_ASSIGNABLE", message });
      }
    }
  }
  state.checked.push("assignees");
  const references = new Set(manifest.edges
    .filter((edge) => edgeLeft(manifest, state, edge))
    .map((edge) => edge.blocked_by)
    .filter((target) => parseReference(target) !== undefined));
  for (const reference of references) {
    await checkBlocker(reader, reference, state);
  }
  state.checked.push("edges and blockers");
  for (const entry of missing) {
    await checkDuplicate(reader, manifest, entry, state);
  }
  state.checked.push("duplicate titles");
  // An order needs the edges to have no cycle, and then nothing is published.
  if (cycle === undefined) {
    checkPublished(manifest, order, state);
  }
}
