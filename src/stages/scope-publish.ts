import {
  type ActingClient,
  addAssignees,
  addBlockedBy,
  checkAssignable,
  closeIssueAs,
  createIssue,
  type DependencyIssue,
  GitHubError,
  IssueClosedError,
  type IssueHandle,
  type IssueRef,
  nibfinLabels,
  readIssueId,
  readBlocking,
  readIssueRecord,
  readIssueSummary,
  readOriginIssues,
  readRepositoryInventory,
  removeAssignees,
  removeBlockedBy,
  type RepositoryInventory,
  setLabels,
  upsertMarkedComment,
} from "../github/index.ts";
import {
  assignablePairs,
  createdMismatch,
  notAssignable,
  scopeMissing,
} from "../github/publish-steps.ts";
import { codeOf } from "./pending.ts";
import { trackProgress } from "./progress.ts";
import { scopeRequestCommentKey } from "./repair-record.ts";
import {
  isIssueUrl,
  type PlannedIssue,
  type PlannedNewIssue,
  type RequestPlan,
} from "./scope-roles.ts";
import { readOrReason } from "./scope-sources.ts";
import { readUsageSummary } from "./usage.ts";

/**
 * The marked comment the Scope stage keeps on the request (Proposal R3.42). Its key
 * lives with the reader rule, which also reads it as a cause comment.
 */
export { scopeRequestCommentKey };

/** What a re-read of the request found: still at Scope, no longer, or edited. */
export type Recheck = "scope" | "stopped" | "changed";

/** What publication works with besides the plan. */
export interface PublishScope {
  client: ActingClient;
  /** The request. */
  issue: IssueRef;
  /** The request's Assignee logins, from the stage's last re-read. */
  assignees: readonly string[];
  /** Removes Core's token from the reason of a failed read before it is logged. */
  redact: (text: string) => string;
  log: (line: string) => void;
  /** Re-reads the snapshot and the request text, like the stage before it acts. */
  recheck: () => Promise<Recheck>;
  /**
   * The lowercase `owner/repo` of the repositories registered with the Worker for
   * this App installation, where a URL blocker may also be (Proposal R4.33).
   */
  registeredRepositories: () => Promise<readonly string[]>;
}

/** A planned Issue that exists: created, reused or adopted. */
export interface PublishedIssue {
  key: string;
  url: string;
}

export type PublishVerdict =
  "REPLAN_REQUIRED" | "PUBLICATION_BLOCKED" | "PARTIAL_PUBLICATION";

/**
 * How publication ended: everything read back and the request is closed; the request
 * is no longer at Scope or was edited (nothing more is written); or a person must
 * act. `error` is the failed or unconfirmed write, absent when the refresh before any
 * write found the verdict.
 */
export type PublishOutcome =
  | { kind: "published"; published: PublishedIssue[] }
  | { kind: "stopped" }
  | { kind: "changed" }
  | {
      kind: "person";
      verdict: PublishVerdict;
      reason: string;
      published: PublishedIssue[];
      error?: unknown;
    };

/** One plan entry and the Issue it is, once known. */
interface Slot {
  entry: PlannedIssue;
  /** Known for reused and adopted Issues; for new ones once created. */
  handle?: IssueHandle;
  /** Closed reused Issues are listed but not written. */
  open: boolean;
}

/**
 * The Blocked by each slot gets: plan keys, and Issue URLs with every planned request
 * replaced by the Issues it published. A planned URL that cannot be used stays as
 * written, is listed in `unusable` (lowercase) and has its reason in `reasons`.
 */
interface PlannedEdges {
  bySlot: Map<Slot, string[]>;
  unusable: Set<string>;
  reasons: string[];
}

/** The Issue URLs a planned URL blocker stands for, or why it cannot be used. */
type Blocker = { urls: string[] } | { refused: string[] };

/**
 * Whom publication assigns. `reassign` is set when the plan's root-cause Issue names
 * the person: `logins` is then that one login, who becomes the only Assignee of the
 * request and of every open published Issue (Proposal R3.70).
 */
interface Assignment {
  logins: readonly string[];
  reassign?: { login: string; rootCause: string };
}

/**
 * What the refresh found: the slots, their Blocked by with the handles of the URLs
 * among them, and the open Issues the request blocks, which move onto the open
 * published Issues, with the request's handle when there are any.
 */
interface Prepared {
  slots: Slot[];
  edges: PlannedEdges["bySlot"];
  blockers: Map<string, IssueHandle>;
  moved: DependencyIssue[];
  request?: IssueHandle;
  assignment: Assignment;
  /** Why the Proposal rule ids were not checked, if they were not. */
  rulesNote?: string;
}

type Refresh =
  | { kind: "ready"; prepared: Prepared }
  | { kind: "person"; verdict: PublishVerdict; reasons: string[]; slots: Slot[] };

const lower = (value: string) => value.toLowerCase();

function isNew(entry: PlannedIssue): entry is PlannedNewIssue {
  return !("reuse" in entry);
}

function parseIssueUrl(url: string): IssueRef {
  const [, owner, repo, , number] = new URL(url).pathname.split("/");
  return { owner, repo, number: Number(number) };
}

function repositoryOf(ref: { owner: string; repo: string }): string {
  return `${ref.owner}/${ref.repo}`;
}

function splitRepository(name: string): { owner: string; repo: string } {
  const [owner, repo] = name.split("/");
  return { owner, repo };
}

/** The `{key, url}` of every slot whose Issue exists, in plan order. */
function publishedOf(slots: readonly Slot[]): PublishedIssue[] {
  return slots.flatMap((slot) =>
    slot.handle === undefined ? [] : [{ key: slot.entry.key, url: slot.handle.url }],
  );
}

/** Issues a person discarded: closed as not planned or as a duplicate. */
function discarded(stateReason: string | null): boolean {
  return stateReason === "not_planned" || stateReason === "duplicate";
}

interface Known {
  /** Lowercase URLs of the Issue's current Blocked by. */
  blockedBy: Set<string>;
  /** Lowercase URLs of the open Issues among them, for the cycle walk. */
  openBlockedBy: string[];
  hasScope: boolean;
}

/** Lowercase URLs of the open Issues in a Blocked by list. */
function openUrls(blockedBy: ReadonlyArray<{ url: string; state: string }>): string[] {
  return blockedBy
    .filter((issue) => issue.state.toLowerCase() === "open")
    .map((issue) => lower(issue.url));
}

/**
 * The read-only checks before the first write (scope skill `## Publish` and
 * `## Requests`): the request's own Issues against the plan's reuses, same-title
 * Issues in each new Issue's repository (an exact match by body is adopted, since its
 * cross-reference may lag), new edges on Issues that already have `scope` or are
 * closed, assignability, and URL blockers that cannot be used. Read failures are
 * thrown.
 */
async function refresh(scope: PublishScope, plan: RequestPlan): Promise<Refresh> {
  const { client } = scope;
  const replan: string[] = [];
  const origins = await readOriginIssues(client, { ...scope.issue, url: plan.request });
  const originUrls = new Set(origins.map((origin) => lower(origin.url)));
  const reuses = new Set(
    plan.issues.flatMap((entry) => (isNew(entry) ? [] : [lower(entry.reuse)])),
  );
  const unlisted = origins.filter((origin) => !reuses.has(lower(origin.url)));
  if (unlisted.length > 0) {
    const urls = unlisted.map((origin) => origin.url).join(", ");
    replan.push(`The request's own Issues ${urls} are not in the plan.`);
  }
  const slots: Slot[] = [];
  const known = new Map<Slot, Known>();
  const inventories = new Map<string, RepositoryInventory>();
  const adopted = new Set<string>();
  for (const entry of plan.issues) {
    if (!isNew(entry)) {
      if (!originUrls.has(lower(entry.reuse))) {
        replan.push(`${entry.reuse} (${entry.key}) is no longer one of its own Issues.`);
        slots.push({ entry, open: false });
        continue;
      }
      const ref = parseIssueUrl(entry.reuse);
      const record = await readIssueRecord(client, ref);
      const handle = await readIssueId(client, ref);
      const slot = { entry, handle, open: record.state === "open" };
      slots.push(slot);
      known.set(slot, {
        blockedBy: new Set(record.blockedBy.map((issue) => lower(issue.url))),
        openBlockedBy: openUrls(record.blockedBy),
        hasScope: record.labels.includes(nibfinLabels.scope),
      });
      continue;
    }
    let inventory = inventories.get(entry.repository);
    if (inventory === undefined) {
      inventory = await readRepositoryInventory(
        client,
        splitRepository(entry.repository),
      );
      inventories.set(entry.repository, inventory);
    }
    const slot: Slot = { entry, open: true };
    slots.push(slot);
    const open = inventory.openIssues.filter((issue) => issue.title === entry.title);
    const adoptable = open.filter(
      (issue) =>
        issue.body === entry.body &&
        !originUrls.has(lower(issue.url)) &&
        !adopted.has(lower(issue.url)),
    );
    const others = [
      ...open.filter((issue) => !adoptable.includes(issue)),
      ...inventory.closedIssues.filter(
        (issue) => issue.title === entry.title && !discarded(issue.stateReason),
      ),
    ];
    if (others.length > 0 || adoptable.length > 1) {
      const urls = [...others, ...adoptable].map((issue) => issue.url).join(", ");
      replan.push(`${entry.key}: ${urls} already has the title "${entry.title}".`);
      continue;
    }
    const [match] = adoptable;
    if (match !== undefined) {
      adopted.add(lower(match.url));
      slot.handle = await readIssueId(client, {
        ...splitRepository(entry.repository),
        number: match.number,
      });
      known.set(slot, {
        blockedBy: new Set(match.blockedBy.map((issue) => lower(issue.url))),
        openBlockedBy: openUrls(match.blockedBy),
        hasScope: match.labels.includes(nibfinLabels.scope),
      });
      scope.log(`${entry.key}: adopting ${match.url}, created earlier`);
    }
  }
  const urlOf = (blocker: string): string | undefined => {
    if (isIssueUrl(blocker)) {
      return lower(blocker);
    }
    const url = slots.find((slot) => slot.entry.key === blocker)?.handle?.url;
    return url === undefined ? undefined : lower(url);
  };
  const edges = await plannedEdges(scope, plan, slots);
  for (const slot of slots) {
    const state = known.get(slot);
    if (state === undefined || !(state.hasScope || !slot.open)) {
      continue;
    }
    const added = (edges.bySlot.get(slot) as string[]).filter((blocker) => {
      const url = urlOf(blocker);
      return url === undefined || !state.blockedBy.has(url);
    });
    if (added.length > 0) {
      const why = slot.open ? "already has `scope`" : "is closed";
      const url = slot.handle?.url;
      replan.push(
        `${url} (${slot.entry.key}) ${why}, but the plan adds Blocked by ` +
          `${added.join(", ")}.`,
      );
    }
  }
  if (replan.length > 0) {
    return { kind: "person", verdict: "REPLAN_REQUIRED", reasons: replan, slots };
  }
  const moved = await movedIssues(scope, slots);
  const assignment = await assignmentOf(scope, plan, slots);
  const blocked = [
    ...(await assigneeReasons(scope, assignment.logins, slots)),
    ...edges.reasons,
    ...(await moveReasons(scope, slots, edges, known, moved)),
  ];
  if (blocked.length > 0) {
    return { kind: "person", verdict: "PUBLICATION_BLOCKED", reasons: blocked, slots };
  }
  const blockers = new Map<string, IssueHandle>();
  for (const url of new Set([...edges.bySlot.values()].flat())) {
    if (isIssueUrl(url)) {
      blockers.set(url, await readIssueId(client, parseIssueUrl(url)));
    }
  }
  const request = moved.length === 0 ? undefined : await readIssueId(client, scope.issue);
  return {
    kind: "ready",
    prepared: {
      slots,
      edges: edges.bySlot,
      blockers,
      moved,
      request,
      assignment,
      rulesNote: plan.rulesNote,
    },
  };
}

/**
 * Why Issues of `repository` cannot block the plan's Issues, or `undefined` when they
 * can: it is the request's or a planned Issue's repository, or it is registered with
 * the Worker. The registered repositories are read only for another repository, once.
 */
function repositoryCheck(
  scope: PublishScope,
  plan: RequestPlan,
): (repository: string) => Promise<string | undefined> {
  const planned = new Set(
    [
      repositoryOf(scope.issue),
      ...plan.issues.map((entry) =>
        isNew(entry) ? entry.repository : repositoryOf(parseIssueUrl(entry.reuse)),
      ),
    ].map(lower),
  );
  let registered: Promise<readonly string[]> | undefined;
  return async (repository) => {
    if (planned.has(lower(repository))) {
      return undefined;
    }
    registered ??= scope.registeredRepositories();
    return (await registered).includes(lower(repository))
      ? undefined
      : `in ${repository}, which is not registered with the Worker for this ` +
          "installation.";
  };
}

/**
 * What a planned URL blocker stands for. Nothing is read from a repository that cannot
 * block. A request (`request` without `scope`, not closed as `delivered`) is never
 * `delivered` itself, so an edge to it would never clear: once it has published and
 * closed as completed, it stands for the open Issues it published, or for none when
 * all of them are delivered. Any other Issue stands for itself.
 */
async function resolveBlocker(
  scope: PublishScope,
  plan: RequestPlan,
  check: ReturnType<typeof repositoryCheck>,
  url: string,
): Promise<Blocker> {
  const ref = parseIssueUrl(url);
  const outside = await check(repositoryOf(ref));
  if (outside !== undefined) {
    return { refused: [outside] };
  }
  if (lower(url) === lower(plan.request)) {
    return {
      refused: [
        "this request itself, which is never `delivered`, so it would never clear " +
          "the Issue; the plan needs another blocker.",
      ],
    };
  }
  const record = await readIssueRecord(scope.client, ref);
  const has = (label: string) => record.labels.includes(label);
  const delivered = record.state === "closed" && has(nibfinLabels.delivered);
  if (!has(nibfinLabels.request) || has(nibfinLabels.scope) || delivered) {
    return { urls: [url] };
  }
  if (record.state === "open") {
    return {
      refused: [
        "a request that has not published its Issues yet. Remove `pending` after " +
          "it has.",
      ],
    };
  }
  const never = (why: string): Blocker => ({
    refused: [
      `a request ${why}, so it will never clear the Issue; the plan needs another ` +
        "blocker.",
    ],
  });
  if (record.stateReason !== "completed") {
    return never(`closed as ${record.stateReason} without publishing`);
  }
  const origins = await readOriginIssues(scope.client, { ...ref, url: record.url });
  // Other Issues may carry the origin line; publication gives its own ones `scope`.
  const published = origins.filter((issue) => issue.labels.includes(nibfinLabels.scope));
  const open = published.filter((issue) => issue.state === "open");
  if (published.length === 0) {
    return never("closed as completed with no published Issue");
  }
  if (
    open.length === 0 &&
    !published.every((issue) => issue.labels.includes(nibfinLabels.delivered))
  ) {
    return never("whose published Issues are all closed, not all as `delivered`");
  }
  const refused: string[] = [];
  for (const issue of open) {
    const why = await check(issue.repository);
    if (why !== undefined) {
      refused.push(`a request that published ${issue.url}, ${why}`);
    }
  }
  if (refused.length > 0) {
    return { refused };
  }
  const urls = open.map((issue) => issue.url);
  scope.log(
    urls.length === 0
      ? `${url} is a request whose published Issues are all delivered; no Blocked by ` +
          "is needed for it"
      : `${url} is a request; using the Issues it published instead: ${urls.join(", ")}`,
  );
  return { urls };
}

/** Resolves each distinct URL blocker once and gives every slot its Blocked by. */
async function plannedEdges(
  scope: PublishScope,
  plan: RequestPlan,
  slots: readonly Slot[],
): Promise<PlannedEdges> {
  const check = repositoryCheck(scope, plan);
  const resolved = new Map<string, Blocker>();
  const edges: PlannedEdges = { bySlot: new Map(), unusable: new Set(), reasons: [] };
  for (const slot of slots) {
    // By key, or by lowercase URL, so one Issue is listed once.
    const found = new Map<string, string>();
    for (const blocker of slot.entry.blockedBy) {
      if (!isIssueUrl(blocker)) {
        found.set(blocker, blocker);
        continue;
      }
      const name = lower(blocker);
      let result = resolved.get(name);
      if (result === undefined) {
        result = await resolveBlocker(scope, plan, check, blocker);
        resolved.set(name, result);
      }
      if ("refused" in result) {
        edges.unusable.add(name);
        found.set(name, blocker);
        edges.reasons.push(
          ...result.refused.map(
            (why) => `${slot.entry.key} is Blocked by ${blocker}, ${why}`,
          ),
        );
        continue;
      }
      for (const url of result.urls) {
        found.set(lower(url), url);
      }
    }
    edges.bySlot.set(slot, [...found.values()]);
  }
  return edges;
}

/**
 * The open Issues the request blocks, except the plan's own Issues: once the request
 * closes they would wait on an Issue that is never `delivered`, so publication moves
 * them onto the open published Issues.
 */
async function movedIssues(
  scope: PublishScope,
  slots: readonly Slot[],
): Promise<DependencyIssue[]> {
  const own = new Set(
    slots.flatMap((slot) => (slot.handle === undefined ? [] : [lower(slot.handle.url)])),
  );
  const blocking = await readBlocking(scope.client, scope.issue);
  return blocking.filter((issue) => issue.state === "open" && !own.has(lower(issue.url)));
}

/** The slots moved Issues wait on: new Issues and open reused or adopted ones. */
function targetsOf(slots: readonly Slot[]): Slot[] {
  return slots.filter((slot) => slot.open);
}

/** How a reason names a slot: its URL, or its key while it is not created yet. */
function slotName(slot: Slot): string {
  return slot.handle?.url ?? `${slot.entry.key} (new)`;
}

/**
 * Why the moved Issues cannot move: there is no open published Issue for them to wait
 * on, or a moved Issue is already upstream of one, so being Blocked by it would make a
 * cycle. The walk goes upstream from every target along open Blocked by edges: a
 * slot's planned edges (without unusable blockers) and, for an Issue that exists, its
 * Blocked by on GitHub (URL blockers and their chains too). Closed Issues are not
 * followed: they either clear (`delivered`) or stop the Issue they block with
 * `pending`. Each Issue is read at most once; read failures are thrown.
 */
async function moveReasons(
  scope: PublishScope,
  slots: readonly Slot[],
  edges: PlannedEdges,
  known: ReadonlyMap<Slot, Known>,
  moved: readonly DependencyIssue[],
): Promise<string[]> {
  if (moved.length === 0) {
    return [];
  }
  const targets = targetsOf(slots);
  if (targets.length === 0) {
    const urls = moved.map((issue) => issue.url).join(", ");
    return [
      `The request blocks ${urls}, but no open published Issue exists for them to ` +
        "wait on.",
    ];
  }
  const movedUrls = new Map(moved.map((issue) => [lower(issue.url), issue.url]));
  const byUrl = new Map(
    slots.flatMap((slot) =>
      slot.handle === undefined ? [] : [[lower(slot.handle.url), slot] as const],
    ),
  );
  const byKey = new Map(slots.map((slot) => [slot.entry.key, slot]));
  type Node = Slot | string;
  const nodeOf = (url: string): Node => byUrl.get(lower(url)) ?? lower(url);
  const upstream = async (node: Node): Promise<Node[]> => {
    if (typeof node !== "string") {
      if (!node.open) {
        return [];
      }
      const planned = (edges.bySlot.get(node) as string[])
        .filter((blocker) => !edges.unusable.has(lower(blocker)))
        .map((blocker): Node =>
          isIssueUrl(blocker) ? nodeOf(blocker) : (byKey.get(blocker) as Slot),
        );
      return [...planned, ...(known.get(node)?.openBlockedBy ?? []).map(nodeOf)];
    }
    const record = await readIssueRecord(scope.client, parseIssueUrl(node));
    return record.state === "open" ? openUrls(record.blockedBy).map(nodeOf) : [];
  };
  const reasons: string[] = [];
  const visited = new Set<Node>(targets);
  const queue: Array<{ node: Node; from: Slot }> = targets.map((target) => ({
    node: target,
    from: target,
  }));
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    const { node, from } = next;
    const url = typeof node === "string" ? movedUrls.get(node) : undefined;
    if (url !== undefined) {
      reasons.push(
        `${url} is already upstream of ${slotName(from)} along open Blocked by ` +
          "edges, so moving the request's Blocked by onto it would make a cycle.",
      );
    }
    for (const found of await upstream(node)) {
      if (!visited.has(found)) {
        visited.add(found);
        queue.push({ node: found, from });
      }
    }
  }
  return reasons;
}

/** The repository of every open new or reused Issue. */
function openRepositories(slots: readonly Slot[]): string[] {
  const names = slots
    .filter((slot) => slot.open)
    .map((slot) =>
      isNew(slot.entry)
        ? slot.entry.repository
        : repositoryOf(parseIssueUrl(slot.entry.reuse)),
    );
  return [...new Set(names)];
}

/**
 * The first Assignee of the root-cause Issue, or why the request cannot move to them:
 * the Issue must be readable and `delivered`, and its first Assignee assignable in the
 * request's repository (else the write on the request would be silently ignored) and in
 * every open published Issue's. Other read failures are thrown.
 */
async function rootCauseLogin(
  scope: PublishScope,
  url: string,
  slots: readonly Slot[],
): Promise<{ login: string } | { why: string }> {
  const found = await readOrReason(
    () => readIssueSummary(scope.client, parseIssueUrl(url)),
    scope.redact,
  );
  if ("reason" in found) {
    return { why: `it could not be read: ${found.reason}` };
  }
  if (found.value === "not-an-issue") {
    return { why: "it is a pull request, not an Issue" };
  }
  const { labels, firstAssignee: login } = found.value;
  if (!labels.includes(nibfinLabels.delivered)) {
    return { why: "it is not delivered" };
  }
  if (login === null) {
    return { why: "it has no Assignee" };
  }
  const repositories = new Map(
    [repositoryOf(scope.issue), ...openRepositories(slots)].map((name) => [
      lower(name),
      name,
    ]),
  );
  for (const repository of repositories.values()) {
    if (!(await checkAssignable(scope.client, splitRepository(repository), login))) {
      return { why: `${login} cannot be assigned in ${repository}` };
    }
  }
  return { login };
}

/**
 * The root-cause Issue's first Assignee when the plan names a usable one, else the
 * request's current Assignees, with a log line saying why; never blocks publication.
 */
async function assignmentOf(
  scope: PublishScope,
  plan: RequestPlan,
  slots: readonly Slot[],
): Promise<Assignment> {
  const { rootCause } = plan;
  if (rootCause === null) {
    return { logins: scope.assignees };
  }
  const found = await rootCauseLogin(scope, rootCause, slots);
  if ("why" in found) {
    scope.log(
      `Keeping the request's Assignees: root-cause Issue ${rootCause}: ${found.why}`,
    );
    return { logins: scope.assignees };
  }
  const { login } = found;
  return { logins: [login], reassign: { login, rootCause } };
}

/** Why the new Issues cannot get the Assignees publication would give them. */
async function assigneeReasons(
  scope: PublishScope,
  logins: readonly string[],
  slots: readonly Slot[],
): Promise<string[]> {
  const reasons: string[] = [];
  if (logins.length === 0) {
    reasons.push("The request has no Assignee for the new Issues.");
  }
  for (const { repository, login } of
    assignablePairs(openRepositories(slots), logins)) {
    if (!(await checkAssignable(scope.client, splitRepository(repository), login))) {
      reasons.push(notAssignable(login, repository));
    }
  }
  return reasons;
}

/** The client of the writes and `before()`, called right before each writer. */
interface Writing {
  client: ActingClient;
  before: () => void;
}

function unconfirmed(operation: string, reason: string): GitHubError {
  return new GitHubError("GITHUB_WRITE_UNCONFIRMED", operation, new Error(reason));
}

/** True when `login` is the one and only entry of `assignees`. */
function isOnly(assignees: readonly string[], login: string): boolean {
  return assignees.length === 1 && lower(assignees[0]) === lower(login);
}

/**
 * Makes `login` the only Assignee of `issue`: adds it first, so the Issue is never
 * without an Assignee, then removes every other one.
 */
async function assignOnly(
  { client, before: mark }: Writing,
  issue: IssueRef,
  login: string,
): Promise<void> {
  mark();
  await addAssignees(client, issue, [login]);
  const { assignees } = await readIssueRecord(client, issue);
  const others = assignees
    .map((assignee) => assignee.login)
    .filter((other) => lower(other) !== lower(login));
  mark();
  await removeAssignees(client, issue, others);
}

/** Planned Issues by key and URL, one per line, or "None.". */
export function listIssues(published: readonly PublishedIssue[]): string {
  return published.length === 0
    ? "None."
    : published.map((issue) => `- ${issue.key}: ${issue.url}`).join("\n");
}

function publishedBody(
  published: readonly PublishedIssue[],
  moved: readonly DependencyIssue[],
  usage: string,
  rulesNote: string | undefined,
): string {
  const lines = moved.map((issue) => `- ${issue.url}`).join("\n");
  return [
    "Nibfin's Scope stage published this request, so it is closed as completed.",
    `Issues:\n${listIssues(published)}`,
    ...(moved.length === 0 ? [] : [`Moved Blocked by:\n${lines}`]),
    ...(rulesNote === undefined
      ? []
      : [`Proposal rule ids were not checked: ${rulesNote}.`]),
    usage,
  ].join("\n\n");
}

/**
 * The writes, in order: when the root-cause Issue names another person, make them the
 * request's only Assignee; create the new Issues and read each back; add every native
 * Blocked by edge and read both directions back; re-check; give each open Issue the
 * request's Assignees (after a reassignment, that person only) and then `scope`;
 * re-check; make each Issue the request blocks Blocked by every open published Issue,
 * then remove the request from its Blocked by (both directions read back); comment the
 * URLs on the request and close it as completed, so it closes only after every move
 * read back.
 */
async function write(
  scope: PublishScope,
  writing: Writing,
  prepared: Prepared,
): Promise<PublishOutcome> {
  const { client, before: mark } = writing;
  const { slots, edges, blockers, moved, assignment } = prepared;
  const { reassign } = assignment;
  if (reassign !== undefined && !isOnly(scope.assignees, reassign.login)) {
    await assignOnly(writing, scope.issue, reassign.login);
    scope.log(
      `Reassigned the request to ${reassign.login}, the first Assignee of root-cause ` +
        `Issue ${reassign.rootCause}`,
    );
  }
  for (const slot of slots) {
    const { entry } = slot;
    if (slot.handle !== undefined || !isNew(entry)) {
      continue;
    }
    const repo = splitRepository(entry.repository);
    mark();
    const handle = await createIssue(client, repo, entry);
    slot.handle = handle;
    scope.log(`${entry.key}: created ${handle.url}`);
    const record = await readIssueRecord(client, handle.ref);
    const { title, body, state } = record;
    if (createdMismatch({ title, body, state }, entry)) {
      throw unconfirmed(
        `create Issue "${entry.title}" in ${entry.repository}`,
        `${handle.url} did not read back with the planned title, body and state`,
      );
    }
  }
  const handleOf = (blocker: string): IssueHandle =>
    blockers.get(blocker) ??
    (slots.find((slot) => slot.entry.key === blocker)?.handle as IssueHandle);
  for (const slot of slots) {
    for (const blocker of edges.get(slot) as string[]) {
      mark();
      await addBlockedBy(client, slot.handle as IssueHandle, handleOf(blocker));
    }
  }
  const first = await scope.recheck();
  if (first !== "scope") {
    return { kind: first };
  }
  for (const slot of slots.filter((candidate) => candidate.open)) {
    const handle = slot.handle as IssueHandle;
    if (reassign === undefined) {
      mark();
      await addAssignees(client, handle.ref, assignment.logins);
    } else {
      // A reused Issue may keep an earlier Assignee, who would still be dispatched
      // if listed first.
      await assignOnly(writing, handle.ref, reassign.login);
    }
    mark();
    const labels = await setLabels(client, handle.ref, { add: [nibfinLabels.scope] });
    if (scopeMissing(labels)) {
      throw unconfirmed(`add scope to ${handle.url}`, "The read-back labels lack scope");
    }
  }
  const second = await scope.recheck();
  if (second !== "scope") {
    return { kind: second };
  }
  for (const issue of moved) {
    const { owner, repo, number, url } = issue;
    const blocked = { ref: { owner, repo, number }, url };
    for (const target of targetsOf(slots)) {
      mark();
      await addBlockedBy(client, blocked, target.handle as IssueHandle);
    }
    mark();
    await removeBlockedBy(client, blocked, prepared.request as IssueHandle);
    scope.log(`Moved the request's Blocked by of ${issue.url}`);
  }
  const published = publishedOf(slots);
  mark();
  const comment = await upsertMarkedComment(
    client,
    scope.issue,
    scopeRequestCommentKey,
    publishedBody(
      published,
      moved,
      await readUsageSummary(client, scope.issue, scope.log),
      prepared.rulesNote,
    ),
  );
  scope.log(`Published ${published.length} Issues (${comment.url})`);
  mark();
  await closeIssueAs(client, scope.issue, "completed");
  scope.log("Closed the request as completed");
  return { kind: "published", published };
}

/**
 * Publishes a verified `PLAN_READY` plan of a request with Core's client, never an
 * agent (Proposal R3.3–R3.6, R3.42; scope skill `## Publish` and `## Requests`).
 * A verdict found before any write is `REPLAN_REQUIRED` or `PUBLICATION_BLOCKED`
 * without an error. A write that fails or cannot be confirmed is caught and returned
 * with its error: `PARTIAL_PUBLICATION` when a write took or may have taken effect,
 * otherwise `PUBLICATION_BLOCKED`. Reads in the refresh that fail are thrown.
 */
export async function publishRequestPlan(
  scope: PublishScope,
  plan: RequestPlan,
): Promise<PublishOutcome> {
  const found = await refresh(scope, plan);
  if (found.kind === "person") {
    return {
      kind: "person",
      verdict: found.verdict,
      reason: found.reasons.join("\n"),
      published: publishedOf(found.slots),
    };
  }
  const { slots } = found.prepared;
  const progress = trackProgress(scope.client);
  // Whether a write was sent before the running writer began: those took effect,
  // since a writer that fails ends publication.
  let earlier = false;
  const before = () => {
    earlier = progress.progressed;
  };
  try {
    return await write(scope, { client: progress.client, before }, found.prepared);
  } catch (error) {
    // The request was closed: nobody is asked, and nothing more is written to it.
    if (error instanceof IssueClosedError) {
      throw error;
    }
    // A refused write took no effect; any other failure of a sent write may have.
    const refused = codeOf(error) === "GITHUB_WRITE_REJECTED";
    const partial = earlier || (progress.progressed && !refused);
    return {
      kind: "person",
      verdict: partial ? "PARTIAL_PUBLICATION" : "PUBLICATION_BLOCKED",
      reason: error instanceof Error ? error.message : String(error),
      published: publishedOf(slots),
      error,
    };
  }
}
