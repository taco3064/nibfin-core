// The MCP tools `publish_plan` and `publish_apply`: they publish a plan made in chat
// with Scope's Publish rules (Proposal R3.1, R3.5, R14.3, R14.18). The first previews;
// the second writes only the manifest whose hash the user confirmed (R5.21). One call
// writes what fits in its subrequests and its time (`publish-time.ts`), and the next one
// finds what exists by the manifest's plan id and goes on.
import { nibfinLabels } from "../github/labels.ts";
import {
  blockedByCycle,
  createdMismatch,
  dependencyOrder,
  edgeMismatch,
  manualSections,
  planIdOf,
  requiredSections,
  scopeMissing,
} from "../github/publish-steps.ts";
import { userOf } from "./github-user.ts";
import { type Answer, call, type Call, type GitHubDeps } from "./github.ts";
import { hashKey } from "./hosts.ts";
import { log, WorkerError } from "./http.ts";
import type { Tool, ToolContext } from "./mcp-tools.ts";
import {
  assess,
  type Assessment,
  dependencies,
  edgeLeft,
  emptyAssessment,
  finalBody,
  existingManual,
  lookup,
  referencesOf,
  scoped,
  stepsLeft,
} from "./publish-checks.ts";
import {
  dependents,
  type Edge,
  type Manifest,
  parseManifest,
  parseReference,
  type PlannedIssue,
} from "./publish-manifest.ts";
import {
  type GitHubIssue,
  issueOf,
  type Reader,
  readGitHub,
  refusedToken,
  repositoryPath,
} from "./publish-read.ts";
import { limitsFrom, timed } from "./publish-time.ts";
import { counted, OutOfRoom, OutOfTime, subrequestLimit } from "./subrequests.ts";

const manifestProperty = {
  type: "object" as const,
  description: "{plan: an id of this plan; conclusion: the PLAN_READY conclusion " +
    "the user saw; issues: [{key, repository: \"owner/repo\", title, body, " +
    "assignees: [login], manual: true for work only a person can do}]; edges: " +
    "[{blocked: key, blocked_by: key or \"owner/repo#n\"}]}; an existing " +
    "blocker is an automatic Issue in delivery or an open, assigned manual Issue " +
    "without `request`, `pending` or `pause`. Each body has the " +
    `headings ${requiredSections.join(", ")}, except the body of a manual Issue, ` +
    `which has ${manualSections.join(", ")}; the body of an automatic Issue has ` +
    "one line `Proposal rules: ` with rule ids or `none`; {{key}} in a body names " +
    "an Issue created before it.",
};

export const publishPlanTool: Tool["definition"] = {
  name: "publish_plan",
  title: "Preview Issue publication",
  description: "Checks a Scope plan made in this chat and shows exactly what " +
    "`publish_apply` would write; it changes nothing. Only call it for a plan that " +
    "is PLAN_READY: every requirement covered, each Issue feasible, ownership and " +
    "dependencies sound, no open decision. `conclusion` must be that conclusion as " +
    "shown to the user. Show the writes to the user, each manual Issue as manual " +
    "without `scope`, each existing manual blocker as an existing manual Issue, " +
    "and ask whether to publish them. If a call ends without an answer, call it " +
    "again: it changes nothing.",
  inputSchema: {
    type: "object",
    properties: { manifest: manifestProperty },
    required: ["manifest"],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true },
};

export const publishApplyTool: Tool["definition"] = {
  name: "publish_apply",
  title: "Publish Issues",
  description: "Publishes the Issues of a manifest. Call it only after the user has " +
    "seen the preview of `publish_plan` and confirmed it, with the same manifest and " +
    "the preview's hash. While it answers `partial`, call it again with the same " +
    "manifest and hash. A manual Issue is created and linked like the others but " +
    "never gets `scope`. If a call ends without an answer, call it again with the " +
    "same manifest and hash: it finds what exists.",
  inputSchema: {
    type: "object",
    properties: {
      manifest: manifestProperty,
      hash: { type: "string", description: "The hash of the previewed plan" },
    },
    required: ["manifest", "hash"],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
};

interface PublishArguments {
  manifest?: object;
  hash?: string;
}

/** The manifest and its creation order, which take no request to work out. */
function parsed(args: PublishArguments) {
  const read = parseManifest(args.manifest);
  if ("reasons" in read) {
    const reasons = read.reasons.map((message) =>
      ({ code: "MANIFEST_INVALID", message }));
    return { refused: { state: "refused", reasons } };
  }
  const { manifest } = read;
  const entries = dependents(manifest);
  // With a cycle there is no order; the checks refuse the manifest then.
  const order = blockedByCycle(entries) === undefined
    ? dependencyOrder(entries)
    : manifest.issues.map((entry) => entry.key);
  return { manifest, order };
}

/** What a call reads and writes with, each ending with a time limit of its own. */
interface Publisher extends Reader {
  /** Sends a write. */
  send: GitHubDeps;
  /** Reads a write back, which goes on after no further step may start. */
  back: Reader;
}

/** Who asks, the hash that names them and the manifest, and what the call works with. */
async function opened(context: ToolContext, token: string, manifest: Manifest) {
  const { env, app, origin, count } = context;
  const { now } = context.deps;
  const limits = limitsFrom(now, context.started ?? now());
  const base = counted(context.deps, count);
  const deps = timed(base, limits.read);
  const user = await userOf(deps, token);
  const read: Reader =
    { deps, env, app, origin, token, count, user, limit: limits.read };
  const publisher: Publisher = {
    ...read,
    send: timed(base, limits.send),
    back: { ...read, deps: timed(base, limits.readBack), limit: limits.readBack },
  };
  const hash = await hashKey(JSON.stringify([user.id, manifest]));
  return { publisher, hash };
}

const urlsOf = (manifest: Manifest, state: Assessment) =>
  manifest.issues.flatMap(({ key }) => {
    const issue = state.found.get(key);
    return issue === undefined ? [] : [{ key, url: issue.url }];
  });

/** Every write of the manifest in creation order, those already made included. */
function writeSet(manifest: Manifest, order: readonly string[], state: Assessment) {
  const references = referencesOf(manifest, state.found);
  return order.map((key) => {
    const entry = manifest.issues.find((found) => found.key === key)!;
    const { repository, title, assignees } = entry;
    const url = state.found.get(key)?.url;
    return {
      key,
      repository,
      title,
      body: finalBody(manifest, entry, references),
      assignees,
      label: entry.manual === true ? "manual, no `scope`" : nibfinLabels.scope,
      blocked_by: manifest.edges.filter((edge) => edge.blocked === key)
        .map((edge) => {
          const known = references.get(edge.blocked_by);
          if (known !== undefined) {
            return known;
          }
          const existing = state.blockers.get(edge.blocked_by);
          return existing !== undefined && existingManual(existing)
            ? `${edge.blocked_by} (existing manual Issue)`
            : edge.blocked_by;
        }),
      ...(url === undefined ? {} : { url }),
    };
  });
}

export async function publishPlan(
  context: ToolContext,
  token: string,
  args: PublishArguments,
): Promise<object> {
  const read = parsed(args);
  if ("refused" in read) {
    return read.refused!;
  }
  const { manifest, order } = read;
  const state = emptyAssessment();
  const { plan, conclusion } = manifest;
  let hash: string;
  try {
    const open = await opened(context, token, manifest);
    hash = open.hash;
    await assess(open.publisher, manifest, order, state);
  } catch (error) {
    if (!(error instanceof OutOfRoom)) {
      throw error;
    }
    const { checked, reasons } = state;
    const message = error instanceof OutOfTime
      ? "GitHub was slow, so the checks did not finish in time. Nothing was written; " +
        "call publish_plan again with the same manifest."
      : "The checks did not fit in one request; call publish_plan again.";
    return { state: "partial", plan, checked, reasons, message };
  }
  const notes = state.notes.length === 0 ? {} : { notes: state.notes };
  if (state.reasons.length > 0) {
    return { state: "refused", plan, reasons: state.reasons, ...notes };
  }
  return {
    ...notes,
    state: "ready",
    plan,
    conclusion,
    writes: writeSet(manifest, order, state),
    left: stepsLeft(manifest, order, state),
    hash,
  };
}

/** A write that could not be confirmed, with what the user is told it was. */
class Unconfirmed extends Error {
  readonly operation: string;

  constructor(operation: string, reason: string) {
    super(reason);
    this.operation = operation;
  }
}

/** Thrown before a step whose write and read-back would not fit. */
class NoRoom extends Error {}

/** A write whose time ran out and that GitHub then did not show. */
class NotSent extends NoRoom {}

/** Refuses to start what takes `needed` subrequests without retries, or too late. */
function room(reader: Reader, needed: number): void {
  if (reader.limit.now() >= reader.limit.startBy) {
    throw new OutOfTime();
  }
  if (reader.count.used + needed > subrequestLimit) {
    throw new NoRoom();
  }
}

/** Runs a write and its read-back; any failure leaves its outcome to be told. */
async function writing<T>(operation: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    refusedToken(error);
    // A refused token is refreshed and the call run again, which re-reads first.
    const refused = error instanceof WorkerError &&
      error.code === "USER_TOKEN_INVALID";
    if (refused || error instanceof Unconfirmed || error instanceof NotSent) {
      throw error;
    }
    // A `CallFailed` says what GitHub's last answer said, or else its status.
    throw new Unconfirmed(operation, (error as Error).message);
  }
}

/**
 * Sends a write. When its time runs out, `done` still reads whether it took effect: if
 * it did not, the step is left for the next call.
 */
async function send(
  publisher: Publisher,
  request: Call & { done: () => Promise<boolean> },
): Promise<Answer> {
  try {
    return await call(publisher.send, request);
  } catch (error) {
    if (!(error instanceof OutOfTime)) {
      throw error;
    }
    if (await request.done()) {
      return { status: 200, data: undefined };
    }
    throw new NotSent();
  }
}

/** The Issue of `entry` that carries the plan line, for a create whose answer is lost. */
async function createdFor(
  reader: Reader,
  manifest: Manifest,
  entry: PlannedIssue,
): Promise<GitHubIssue | undefined> {
  const { issues, complete } = await lookup(reader, entry.repository, manifest);
  const found = issues.find((issue) => issue.title === entry.title &&
    issue.userId === reader.user.id && planIdOf(issue.body) === manifest.plan);
  if (found === undefined && !complete) {
    const message = "Whether the Issue was created could not be read";
    throw new WorkerError(502, "GITHUB_UNAVAILABLE", message);
  }
  return found;
}

const readIssue = async (reader: Reader, repository: string, number: number) =>
  issueOf((await readGitHub(
    reader, `${repositoryPath(repository)}/issues/${number}`)).data);

async function create(
  publisher: Publisher,
  manifest: Manifest,
  entry: PlannedIssue,
  state: Assessment,
): Promise<void> {
  const { key, repository, title, assignees } = entry;
  const body = finalBody(manifest, entry, referencesOf(manifest, state.found));
  room(publisher, 2);
  const operation = `create ${key} in ${repository}`;
  await writing(operation, async () => {
    let found: GitHubIssue | undefined;
    const answer = await send(publisher, {
      method: "POST",
      path: `${repositoryPath(repository)}/issues`,
      auth: publisher.token,
      body: { title, body, assignees },
      done: async () => {
        found = await createdFor(publisher.back, manifest, entry);
        return found !== undefined;
      },
    });
    const made = found ?? issueOf(answer.data);
    state.found.set(key, made);
    const readBack = await readIssue(publisher.back, repository, made.number);
    if (createdMismatch(readBack, { title, body, assignees })) {
      throw new Unconfirmed(operation,
        `${made.url} did not read back with the planned title, body, state and ` +
          "Assignees");
    }
    state.found.set(key, readBack);
  });
}

/** The blocker of an edge: a planned Issue, or an existing one the checks read. */
function blockerOf(
  manifest: Manifest,
  edge: Edge,
  state: Assessment,
): { repository: string; issue: GitHubIssue } {
  const reference = parseReference(edge.blocked_by);
  if (reference !== undefined) {
    const issue = state.blockers.get(edge.blocked_by)!;
    return { repository: reference.repository, issue };
  }
  const { repository } = manifest.issues.find((e) => e.key === edge.blocked_by)!;
  return { repository, issue: state.found.get(edge.blocked_by)! };
}

const urls = (issues: readonly GitHubIssue[]) => issues.map((issue) => issue.url);

async function addEdge(
  publisher: Publisher,
  manifest: Manifest,
  edge: Edge,
  state: Assessment,
): Promise<void> {
  const { repository } = manifest.issues.find((e) => e.key === edge.blocked)!;
  const blocked = state.found.get(edge.blocked)!;
  const blocker = blockerOf(manifest, edge, state);
  room(publisher, 3);
  const operation = `add Blocked by ${edge.blocked_by} to ${edge.blocked}`;
  await writing(operation, async () => {
    const { back } = publisher;
    const blockedBy = async () =>
      urls(await dependencies(back, repository, blocked.number, "blocked_by"));
    await send(publisher, {
      method: "POST",
      path: `${repositoryPath(repository)}/issues/${blocked.number}` +
        "/dependencies/blocked_by",
      auth: publisher.token,
      body: { issue_id: blocker.issue.id },
      done: async () => edgeMismatch(
        await blockedBy(), undefined, blocked.url, blocker.issue.url) === undefined,
    });
    const blocking = await dependencies(
      back, blocker.repository, blocker.issue.number, "blocking");
    const reason = edgeMismatch(
      await blockedBy(), urls(blocking), blocked.url, blocker.issue.url);
    if (reason !== undefined) {
      throw new Unconfirmed(operation, reason);
    }
    state.present.add(edge);
  });
}

/**
 * The other direction of the edges an earlier call added, which it may not have read
 * back. No Issue has `scope` yet when this matters: `scope` follows this check.
 */
async function verifyEdges(
  publisher: Publisher,
  manifest: Manifest,
  edges: readonly Edge[],
  state: Assessment,
): Promise<void> {
  const blocking = new Map<string, string[]>();
  for (const edge of edges) {
    const reference = parseReference(edge.blocked_by);
    const repository = reference?.repository ??
      manifest.issues.find((e) => e.key === edge.blocked_by)!.repository;
    // A present existing blocker was not checked again, so only its number is known.
    const number = reference?.number ?? state.found.get(edge.blocked_by)!.number;
    const name = `${repository}#${number}`.toLowerCase();
    let list = blocking.get(name);
    if (list === undefined) {
      room(publisher, 1);
      list = urls(await writing(`read back Blocked by of ${edge.blocked}`,
        () => dependencies(publisher.back, repository, number, "blocking")));
      blocking.set(name, list);
    }
    const blocked = state.found.get(edge.blocked)!.url;
    if (!list.some((url) => url.toLowerCase() === blocked.toLowerCase())) {
      throw new Unconfirmed(`add Blocked by ${edge.blocked_by} to ${edge.blocked}`,
        "The blocker's blocking list lacks the Issue");
    }
  }
}

async function addScope(
  publisher: Publisher,
  manifest: Manifest,
  entry: PlannedIssue,
  state: Assessment,
): Promise<void> {
  const { key, repository, title, assignees } = entry;
  const issue = state.found.get(key)!;
  const body = finalBody(manifest, entry, referencesOf(manifest, state.found));
  const path = `${repositoryPath(repository)}/issues/${issue.number}`;
  room(publisher, 2);
  const operation = `add scope to ${key}`;
  const read = () => readIssue(publisher.back, repository, issue.number);
  await writing(operation, async () => {
    await send(publisher, {
      method: "POST",
      path: `${path}/labels`,
      auth: publisher.token,
      body: { labels: [nibfinLabels.scope] },
      done: async () => scoped(await read()),
    });
    const readBack = await read();
    if (scopeMissing(readBack.labels) ||
      createdMismatch(readBack, { title, body, assignees })) {
      throw new Unconfirmed(operation,
        `${issue.url} did not read back with scope and the planned body and ` +
          "Assignees");
    }
    state.found.set(key, readBack);
  });
}

/** The writes left: every Issue, then every edge, and only then `scope` (R3.5). */
async function write(
  publisher: Publisher,
  manifest: Manifest,
  order: readonly string[],
  state: Assessment,
): Promise<void> {
  const entries = order.map((key) =>
    manifest.issues.find((entry) => entry.key === key)!);
  const automatic = entries.filter(({ manual }) => manual !== true);
  const published = automatic.some(({ key }) => scoped(state.found.get(key)));
  const earlier = [...state.present];
  for (const entry of entries) {
    if (!state.found.has(entry.key)) {
      await create(publisher, manifest, entry, state);
    }
  }
  for (const edge of manifest.edges) {
    if (edgeLeft(manifest, state, edge)) {
      await addEdge(publisher, manifest, edge, state);
    }
  }
  if (!published) {
    await verifyEdges(publisher, manifest, earlier, state);
  }
  for (const entry of automatic) {
    if (!scoped(state.found.get(entry.key))) {
      await addScope(publisher, manifest, entry, state);
    }
  }
}

export async function publishApply(
  context: ToolContext,
  token: string,
  args: PublishArguments,
): Promise<object> {
  const read = parsed(args);
  if ("refused" in read) {
    return read.refused!;
  }
  const { manifest, order } = read;
  const state = emptyAssessment();
  const progress = () => ({
    plan: manifest.plan,
    issues: urlsOf(manifest, state),
    left: stepsLeft(manifest, order, state),
  });
  const again = "Call publish_apply again with the same manifest and hash.";
  const slow = "GitHub was slow, so this call stopped before finishing. Call " +
    "publish_apply again with the same manifest and hash; it finds what already " +
    "exists.";
  try {
    const { publisher, hash } = await opened(context, token, manifest);
    if (args.hash !== hash) {
      const message = "The manifest is not the one the hash names; preview it with " +
        "publish_plan and have the user confirm it";
      throw new WorkerError(409, "PLAN_CHANGED", message);
    }
    await assess(publisher, manifest, order, state);
    if (state.reasons.length > 0) {
      return { state: "refused", reasons: state.reasons, ...progress() };
    }
    await write(publisher, manifest, order, state);
  } catch (error) {
    if (error instanceof OutOfTime || error instanceof NotSent) {
      return { state: "partial", ...progress(), message: slow };
    }
    if (error instanceof NoRoom || error instanceof OutOfRoom) {
      return { state: "partial", ...progress(), message: again };
    }
    if (error instanceof Unconfirmed) {
      log("PUBLICATION_UNCONFIRMED", { issues: state.found.size });
      const { operation, message } = error;
      return { state: "unconfirmed", operation, reason: message, ...progress() };
    }
    throw error;
  }
  log("PLAN_PUBLISHED", { issues: state.found.size });
  const closed = [...state.found.values()]
    .filter((issue) => issue.state !== "open")
    .map((issue) => issue.url);
  return {
    state: "published",
    plan: manifest.plan,
    issues: urlsOf(manifest, state),
    ...(closed.length === 0 ? {} : { closed }),
  };
}
