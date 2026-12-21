// The `request` Issue for new CodeQL alerts on a repository's default branch (Proposal
// R3.80, R3.82). A delivery only stores its alert, as GitHub waits 10 seconds for the
// answer and does not send it again; a pass in the background of a webhook then files
// what waits, in one open `request` for each repository. The passes of an installation
// run one after another, so that alerts arriving together open one Issue. No timer or
// poll exists (R1.15): what a pass leaves waits for the next webhook, at most 24 hours.
import type { DurableObjectStorage } from "cloudflare:workers";
import { nibfinLabels } from "../github/labels.ts";
import type { Alert } from "./codeql-alert.ts";
import {
  addAssignee,
  addRequestLabel,
  alertToken,
  comments,
  createComment,
  createRequest,
  type Delivery,
  deliveryOf,
  type FoundIssue,
  isAssignable,
  mergedLast,
  openIssues,
  ownerUser,
  readIssue,
  type Repository,
} from "./codeql-github.ts";
import type { Config } from "./config.ts";
import { type GitHubDeps, perPage } from "./github.ts";
import { isQuotaError, log, quotaCode, WorkerError } from "./http.ts";
import {
  alertKey,
  alertNumberPrefix,
  alertPrefix,
  repoAlerts,
} from "./keys.ts";
import { isRegistered } from "./registry.ts";
import { counted, OutOfRoom } from "./subrequests.ts";

export const requestTitle = "New CodeQL alerts on the default branch";

/** How long an alert waits to be filed. */
const keptMs = 24 * 60 * 60 * 1000;
/**
 * The subrequests a pass counts as used when it starts, which leaves the rest of the
 * invocation to the reads of offline limits and the usage count.
 */
const reserved = 25;
/** The most text of alerts in one write, under GitHub's limit on a body or comment. */
const textLimit = 60_000;
/**
 * The most commits whose alerts open a request, so that reading their pull requests
 * stays within the subrequests of a pass.
 */
const commitLimit = 4;
/** Pages of open requests looked through. */
const requestPages = 3;
/** The newest comments of a request looked through for alerts it lists. */
const commentsRead = 200;

/** An alert that waits to be filed. */
export interface Waiting extends Alert {
  /** The repository as its delivery named it. */
  repo: string;
  /** When it was first stored. */
  at: number;
}

/** How an alert is named in the hidden marker of the text that lists it. */
const idOf = ({ number, commit }: Alert) => `${number}-${commit ?? "none"}`;
const markerOf = (alert: Alert) => `<!-- nibfin:codeql-${idOf(alert)} -->`;
const keyOf = (alert: Waiting) =>
  alertKey(alert.repo, alert.number, alert.commit ?? "none");

/**
 * The alerts a text lists. A marker counts only at the start of a line, where no value
 * of an alert can put one.
 */
function markersIn(text: string): Array<{ id: string; commit: string | null }> {
  const found = text.matchAll(/^<!-- nibfin:codeql-(\d+)-([0-9a-f]+|none) -->/gm);
  return [...found].map(([, number, commit]) => ({
    id: `${number}-${commit}`,
    commit: commit === "none" ? null : commit,
  }));
}

/** Keeps an alert until it is filed; a repeated delivery changes nothing. */
export async function keepAlert(
  storage: DurableObjectStorage,
  repo: string,
  alert: Alert,
  now: number,
): Promise<void> {
  const waiting: Waiting = { ...alert, repo, at: now };
  if ((await storage.get(keyOf(waiting))) === undefined) {
    await storage.put(keyOf(waiting), waiting);
  }
}

/** Drops a dismissed alert that still waits, so that it is not filed (R3.81). */
export async function withdrawAlert(
  storage: DurableObjectStorage,
  repo: string,
  number: number,
): Promise<void> {
  const prefix = alertNumberPrefix(repo, number);
  for (const key of (await storage.list({ prefix })).keys()) {
    await storage.delete(key);
  }
}

/** The entries under `prefix`, in the order they were stored. */
async function waitingAlerts(
  storage: DurableObjectStorage,
  prefix: string,
): Promise<Waiting[]> {
  const rows = await storage.list<Waiting>({ prefix });
  return [...rows.values()].sort((a, b) => a.at - b.at || a.number - b.number);
}

/** What a pass needs of the Worker. */
export interface AlertContext {
  storage: DurableObjectStorage;
  config: Config;
  deps: GitHubDeps;
  installation: number;
}

/** The end of each object's latest pass. */
const passes = new WeakMap<DurableObjectStorage, Promise<void>>();
/** The request each object last filed for a repository, which a list may not show. */
const filedIssues = new WeakMap<DurableObjectStorage, Map<string, number>>();

/** `value` in a code span that no run of backticks inside it can close. */
function code(value: string | null): string {
  if (value === null) {
    return "not given";
  }
  const longest = Math.max(0, ...[...value.matchAll(/`+/g)].map(([run]) => run.length));
  const fence = "`".repeat(longest + 1);
  const pad = value.startsWith("`") || value.endsWith("`") ? " " : "";
  return `${fence}${pad}${value}${pad}${fence}`;
}

function blockOf(alert: Waiting): string {
  const { number, url, rule, severity, path, line, commit } = alert;
  return [
    markerOf(alert),
    `- Alert ${number}: ${url ?? "link not given"}`,
    `  - Rule: ${code(rule)}`,
    `  - Severity: ${code(severity)}`,
    `  - File and line: ${code(path)}, line ${line ?? "not given"}`,
    `  - Commit: ${commit ?? "not given"}`,
  ].join("\n");
}

/** The first of `alerts` whose text fits in one write. */
function fitting(alerts: readonly Waiting[]): Waiting[] {
  let length = 0;
  const kept: Waiting[] = [];
  for (const alert of alerts) {
    length += blockOf(alert).length + 1;
    if (length > textLimit) {
      break;
    }
    kept.push(alert);
  }
  return kept;
}

const textOfAlerts = (lead: string, alerts: readonly Waiting[]) =>
  [lead, "", ...alerts.map(blockOf)].join("\n");

/** The first `commitLimit` distinct commits of `alerts`. */
function commitsOf(alerts: ReadonlyArray<{ commit: string | null }>): string[] {
  const commits = alerts.flatMap(({ commit }) => commit ?? []);
  return [...new Set(commits)].slice(0, commitLimit);
}

/** `read`, made only once for each key. */
function once<K, V>(read: (key: K) => Promise<V>): (key: K) => Promise<V> {
  const made = new Map<K, Promise<V>>();
  return (key) => {
    const result = made.get(key) ?? read(key);
    made.set(key, result);
    return result;
  };
}

/**
 * Tells who a request for alerts on some commits is assigned to (R3.82): the first
 * Assignee of the Issue merged last among those that hold them, else of the one before
 * it, and without any the repository's owner, if that is a user. What it read is kept,
 * so that choosing again for fewer commits reads nothing twice.
 */
function assigneeChooser(
  at: Repository,
): (commits: readonly string[]) => Promise<string | undefined> {
  const delivered = once((commit: string) => deliveryOf(at, commit));
  const issueOf = once((number: number) => readIssue(at, number));
  const assignable = once((login: string) => isAssignable(at, login));
  const owner = once(() => ownerUser(at));
  return async (commits) => {
    const deliveries: Delivery[] = [];
    for (const commit of commits) {
      const delivery = await delivered(commit);
      if (delivery !== undefined) {
        deliveries.push(delivery);
      }
    }
    deliveries.sort(mergedLast);
    for (const number of new Set(deliveries.map(({ issue }) => issue))) {
      const issue = await issueOf(number);
      // A branch can be named for a number that is no Issue.
      const login = issue?.pullRequest === false ? issue.assignees.at(0) : undefined;
      if (login !== undefined && await assignable(login)) {
        return login;
      }
    }
    return owner(undefined);
  };
}

/** Whether Nibfin wrote the Issue for one of the `waiting` alerts. */
function isOurs(issue: FoundIssue, waiting: ReadonlySet<string>): boolean {
  return issue.bot && markersIn(issue.body).some(({ id }) => waiting.has(id));
}

/**
 * The open Issue that takes the alerts: one Nibfin wrote for a waiting alert, which may
 * still lack its label, else the newest open `request` of the title. Without a label an
 * Issue counts only as the former.
 */
async function findRequest(
  context: AlertContext,
  at: Repository,
  alerts: readonly Waiting[],
): Promise<{ issue: FoundIssue; ours: boolean } | undefined> {
  const waiting = new Set(alerts.map(idOf));
  const titled = (issue: FoundIssue) =>
    issue.open && !issue.pullRequest && issue.title === requestTitle;
  const requests: FoundIssue[] = [];
  let ours: FoundIssue | undefined;
  const look = (issues: readonly FoundIssue[]) => {
    const found = issues.filter(titled);
    ours ??= found.find((issue) => isOurs(issue, waiting));
    requests.push(
      ...found.filter((issue) => issue.labels.includes(nibfinLabels.request)));
    return found.length > 0;
  };

  const last = filedIssues.get(context.storage)?.get(at.repo.toLowerCase());
  const remembered = last === undefined ? undefined : await readIssue(at, last);
  look(remembered === undefined ? [] : [remembered]);
  for (let page = 1; ours === undefined && page <= requestPages; page += 1) {
    const { issues, full } = await openIssues(at, page, nibfinLabels.request);
    if (look(issues) || !full) {
      break;
    }
  }
  if (ours === undefined) {
    look((await openIssues(at, 1)).issues);
  }
  if (ours !== undefined) {
    return { issue: ours, ours: true };
  }
  const newest = requests.sort((a, b) => b.number - a.number).at(0);
  return newest === undefined ? undefined : { issue: newest, ours: false };
}

function remember(context: AlertContext, repo: string, number: number): void {
  const known = filedIssues.get(context.storage) ?? new Map<string, number>();
  filedIssues.set(context.storage, known.set(repo.toLowerCase(), number));
}

/** Gives a request of ours what its creation left out, `request` last. */
async function complete(
  at: Repository,
  issue: FoundIssue,
  assignee: () => Promise<string | undefined>,
): Promise<void> {
  if (issue.assignees.length === 0) {
    const login = await assignee();
    if (login !== undefined) {
      await addAssignee(at, issue.number, login);
    }
  }
  // The label comes last, so Scope never sees a request it cannot route.
  if (!issue.labels.includes(nibfinLabels.request)) {
    await addRequestLabel(at, issue.number);
  }
}

/** The alerts that Nibfin's own text on the Issue lists. */
async function listedOn(at: Repository, issue: FoundIssue): Promise<Set<string>> {
  const texts = issue.bot ? [issue.body] : [];
  const first = Math.floor(Math.max(0, issue.comments - commentsRead) / perPage) + 1;
  for (let page = first; page <= Math.ceil(issue.comments / perPage); page += 1) {
    const found = await comments(at, issue.number, page);
    texts.push(...found.filter(({ bot }) => bot).map(({ body }) => body));
  }
  return new Set(texts.flatMap((text) => markersIn(text).map(({ id }) => id)));
}

/**
 * Whether a comment listing all of `alerts` was added after the `count` comments the
 * Issue had.
 */
async function isCommented(
  at: Repository,
  issue: number,
  count: number,
  alerts: readonly Waiting[],
): Promise<boolean> {
  for (let page = Math.floor(count / perPage) + 1; ; page += 1) {
    const found = await comments(at, issue, page);
    const has = found.some(({ bot, body }) => {
      const listed = new Set(markersIn(body).map(({ id }) => id));
      return bot && alerts.every((alert) => listed.has(idOf(alert)));
    });
    if (has || found.length < perPage) {
      return has;
    }
  }
}

/** Those of `alerts` that were not withdrawn since they were read. */
async function stillWaiting(
  context: AlertContext,
  repo: string,
  alerts: readonly Waiting[],
): Promise<Waiting[]> {
  const rows = await context.storage.list({ prefix: repoAlerts(repo) });
  return alerts.filter((alert) => rows.has(keyOf(alert)));
}

async function drop(
  storage: DurableObjectStorage,
  alerts: readonly Waiting[],
): Promise<void> {
  for (const alert of alerts) {
    await storage.delete(keyOf(alert));
  }
}

/** Comments the alerts that an open request does not list yet, then drops them all. */
async function addTo(
  context: AlertContext,
  at: Repository,
  issue: FoundIssue,
  alerts: readonly Waiting[],
): Promise<void> {
  const listed = await listedOn(at, issue);
  await drop(context.storage, alerts.filter((alert) => listed.has(idOf(alert))));
  const fresh = alerts.filter((alert) => !listed.has(idOf(alert)));
  const added = fitting(await stillWaiting(context, at.repo, fresh));
  if (added.length === 0) {
    return;
  }
  const body = textOfAlerts("New CodeQL alerts:", added);
  await createComment(at, issue.number, body, () =>
    isCommented(at, issue.number, issue.comments, added));
  await drop(context.storage, added);
  log("ALERTS_FILED", { repo: at.repo, alerts: added.length });
}

/** Files `alerts` on the request found: completes ours, then adds what it lacks. */
async function fileOn(
  context: AlertContext,
  at: Repository,
  { issue, ours }: { issue: FoundIssue; ours: boolean },
  alerts: readonly Waiting[],
): Promise<void> {
  if (ours) {
    remember(context, at.repo, issue.number);
    const commits = commitsOf(markersIn(issue.body));
    await complete(at, issue, () => assigneeChooser(at)(commits));
  }
  await addTo(context, at, issue, alerts);
}

/** Opens a new request for the alerts of at most `commitLimit` commits. */
async function open(
  context: AlertContext,
  at: Repository,
  alerts: readonly Waiting[],
): Promise<void> {
  const commits = new Set<string | null>([null, ...commitsOf(alerts)]);
  const chosen = fitting(alerts.filter(({ commit }) => commits.has(commit)));
  const choose = assigneeChooser(at);
  let listed = chosen;
  let assignee: string | undefined;
  let held: string[];
  // Alerts can be withdrawn while GitHub is read. The Assignee must come from the
  // commits of those the request lists, so it is chosen again when a commit left.
  do {
    held = commitsOf(listed);
    assignee = await choose(held);
    listed = await stillWaiting(context, at.repo, listed);
    if (listed.length === 0) {
      return;
    }
  } while (commitsOf(listed).length < held.length);
  const lead = "CodeQL raised these alerts on the default branch.";
  const unassigned = assignee === undefined
    ? "\n\nNo Assignee could be chosen: a member must assign this request."
    : "";
  const body = `${textOfAlerts(lead, listed)}${unassigned}`;
  let found: { issue: FoundIssue; ours: boolean } | undefined;
  const number = await createRequest(
    at, { title: requestTitle, body, assignee }, async () => {
      found = await findRequest(context, at, listed);
      return found !== undefined;
    });
  if (number === undefined) {
    await fileOn(context, at, found!, alerts);
    return;
  }
  remember(context, at.repo, number);
  const created = await readIssue(at, number);
  if (created !== undefined) {
    await complete(at, created, () => Promise.resolve(assignee));
  }
  await drop(context.storage, listed);
  log("ALERTS_FILED", { repo: at.repo, alerts: listed.length });
}

/**
 * The alerts to file, after those of unregistered repositories and those that waited
 * too long are removed.
 */
async function current(context: AlertContext): Promise<Waiting[]> {
  const { storage, deps } = context;
  const all = await waitingAlerts(storage, alertPrefix);
  const expired = new Map<string, number>();
  const kept: Waiting[] = [];
  for (const alert of all) {
    if (!(await isRegistered(storage, alert.repo))) {
      await drop(storage, [alert]);
    } else if (deps.now() - alert.at >= keptMs) {
      await drop(storage, [alert]);
      expired.set(alert.repo, (expired.get(alert.repo) ?? 0) + 1);
    } else {
      kept.push(alert);
    }
  }
  for (const [repo, alerts] of expired) {
    log("ALERTS_DROPPED", { repo, alerts });
  }
  return kept;
}

function codeOfFailure(error: unknown): string {
  if (error instanceof WorkerError) {
    return error.code;
  }
  if (error instanceof OutOfRoom) {
    return "SUBREQUEST_LIMIT";
  }
  return isQuotaError(error) ? quotaCode : "WORKER_FAILED";
}

/**
 * Files the waiting alerts of one repository: `own` when it has some, else the one
 * whose alert waited longest, so that a repository that keeps failing does not hold
 * back another one's own deliveries.
 */
async function pass(context: AlertContext, own: string | undefined): Promise<void> {
  const { storage, config, installation } = context;
  let repo: string | undefined;
  try {
    const all = await current(context);
    const isOwn = (alert: Waiting) => alert.repo.toLowerCase() === own?.toLowerCase();
    repo = (all.find(isOwn) ?? all.at(0))?.repo;
    if (repo === undefined) {
      return;
    }
    const alerts = await waitingAlerts(storage, repoAlerts(repo));
    const deps = counted(context.deps, { used: reserved });
    const token = await alertToken(deps, config, installation, repo);
    const at: Repository = { deps, token, repo };
    const found = await findRequest(context, at, alerts);
    await (found === undefined
      ? open(context, at, alerts)
      : fileOn(context, at, found, alerts));
  } catch (error) {
    log("ALERTS_NOT_FILED", {
      ...(repo === undefined ? {} : { repo }),
      error: codeOfFailure(error),
    });
  }
}

/**
 * One pass, after every earlier one of this object ended. It never fails: what it
 * could not file waits for a later webhook.
 */
export function fileAlerts(context: AlertContext, own?: string): Promise<void> {
  const { storage } = context;
  const run = (passes.get(storage) ?? Promise.resolve()).then(() => pass(context, own));
  passes.set(storage, run);
  return run;
}
