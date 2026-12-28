// The exclusion flow of a `pending` Issue (Proposal R5.20, R9.52–R9.56): reading its
// repair record and answering the record's options with a decision comment (R4.51).
// The `/exclusion` routes and the MCP tool both use it; the MCP views compute each
// `pending` Issue's state with `exclusionState` too. Every read and write of the
// Issue is made with the user's own token, so it never does more than the user may
// (R14.1); only the App's slug is read as the App. Nothing is stored (R2.12).
import { isFixFirstCode, readCause } from "../stages/cause-format.ts";
import {
  currentCause,
  formatDecision,
  isMachineComment,
  isPendingCurrent,
  normalize,
  parseDecision,
  parseRepairRecord,
  pendingCommentKey,
  recordCovers,
  repairCommentKey,
  type RepairStatus,
  scopeRequestCommentKey,
} from "../stages/repair-format.ts";
import type { Config } from "./config.ts";
import { type BugReport, type Option, parseRecordText, type Step, validOptions }
  from "./exclusion-text.ts";
import { appSlug } from "./github-app.ts";
import { repoAccess, userOf } from "./github-user.ts";
import {
  call,
  type GitHubDeps,
  perPage,
  record as fields,
  unavailable,
} from "./github.ts";
import { json, readBody, WorkerError } from "./http.ts";
import { userToken } from "./identify.ts";
import { repoName } from "./registry.ts";

/**
 * Pages of an Issue's events and comments read, 100 a page. With the other calls of an
 * answer, and the rerun after a refreshed token, this stays within the 50 subrequests
 * of a request on Cloudflare's free plan.
 */
export const maxEventPages = 3;
export const maxCommentPages = 4;

const noRecordReason =
  "No repair record covers this stop yet; see the pending comment";

/** For a stop without a current comment of Nibfin's, so that there is none to read. */
const noCauseReason =
  "No current Nibfin comment explains this stop. To let Nibfin go on, use resume.";

/** The names the MCP tools give the record's states. */
export const repairStates = {
  repairing: "repairing",
  "waiting-for-choice": "choose",
  "needs-person": "act",
} as const;

/** Where an Issue is. */
export interface Target {
  /** `owner/name`. */
  repo: string;
  issue: number;
}

/** The person's answer: one listed option, or their own words. */
export type Decision = { option: number } | { reply: string };

/** A comment of the Issue, as the state is computed from it. */
export interface Comment {
  id: number;
  url: string;
  body: string;
  login: string;
  userId: number;
  createdAt: string;
  updatedAt: string;
}

/** The newest comment Core can take as the decision on the record. */
export interface Newest {
  id: number;
  url: string;
  author: string;
  /** The option it chooses; null for the author's own words. */
  option: number | null;
}

export interface Exclusion {
  repo: string;
  issue: number;
  url: string;
  title: string;
  pending: boolean;
  paused: boolean;
  /** True when the Issue is closed. */
  closed: boolean;
  /** Null without `pending`. */
  state: RepairStatus | null;
  reason: string;
  category: string;
  done: string;
  advice: string;
  evidence: string;
  options: Option[];
  steps: Step[];
  bug_report: BugReport | null;
  /** The record that covers the stop; `ref` is what an answer to it sends back. */
  record: { id: number; url: string; for: string; ref: string } | null;
  /** The comment that explains the stop. */
  cause: { key: string; url: string } | null;
  newest: Newest | null;
  you: { login: string; can_answer: boolean };
}

/**
 * Nibfin's repair record written before the current comment, which it therefore does
 * not cover. Its texts are data: they were written for an earlier state of the Issue.
 */
export interface OlderRecord {
  url: string;
  /** With `steps`, only of a record that asks a person to act. */
  advice?: string;
  steps?: Step[];
}

/**
 * What is known of a stop with a current comment that no record covers, for the MCP
 * tool only: the HTTP route and the views do not carry it.
 */
export interface Uncovered {
  /** Whether the comment names a cause a person has to fix before Nibfin goes on. */
  fixFirst: boolean;
  older?: OlderRecord;
}

/** What one read of an Issue gives: the answer and what a write needs besides. */
interface Snapshot {
  view: Exclusion;
  userId: number;
  /** The newest candidate's normalized text and author. */
  latest: { text: string; userId: number } | undefined;
  /** The record's `updated_at`; a decision is created after it. */
  since: string;
  uncovered: Uncovered | undefined;
}

/** The older record as the MCP tool shows it, from a comment with a state line. */
function olderRecord({ url, body }: Comment, status: RepairStatus): OlderRecord {
  // Only a person's record has advice that can fit a person's next step: that of a
  // `repairing` record says to do nothing.
  if (status !== "needs-person") {
    return { url };
  }
  const { advice, steps } = parseRecordText(body);
  return {
    url,
    ...(advice === "" ? {} : { advice }),
    ...(steps.length === 0 ? {} : { steps }),
  };
}

const textOf = (value: unknown) => (typeof value === "string" ? value : "");

const malformed = (what: string) =>
  new WorkerError(502, "GITHUB_UNAVAILABLE", `GitHub returned no ${what}`);

function issuePath({ repo, issue }: Target): string {
  const [owner, name] = repo.split("/");
  return `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}` +
    `/issues/${issue}`;
}

async function readIssue(deps: GitHubDeps, token: string, target: Target) {
  const request = { method: "GET", path: issuePath(target), auth: token };
  const answer = await call(deps, request, true).catch((error: unknown) => {
    throw unavailable("Reading the Issue", error);
  });
  if (answer.status === 404) {
    const message = "There is no such Issue, or you cannot see it";
    throw new WorkerError(404, "ISSUE_NOT_FOUND", message);
  }
  const { title, html_url: url, labels, state } = fields(answer.data);
  if (!Array.isArray(labels)) {
    throw malformed("Issue");
  }
  const names = labels.map((label) => textOf(fields(label).name).toLowerCase());
  return {
    title: textOf(title),
    url: textOf(url),
    pending: names.includes("pending"),
    paused: names.includes("pause"),
    closed: textOf(state) === "closed",
  };
}

/** Every entry of a paged list of the Issue, within `maxPages`. */
async function list(
  deps: GitHubDeps,
  token: string,
  path: string,
  maxPages: number,
): Promise<Record<string, unknown>[]> {
  const found: Record<string, unknown>[] = [];
  for (let page = 1; page <= maxPages; page += 1) {
    const separator = path.includes("?") ? "&" : "?";
    const paged = `${path}${separator}per_page=${perPage}&page=${page}`;
    const answer = await call(deps, { method: "GET", path: paged, auth: token })
      .catch((error: unknown) => {
        throw unavailable("Reading the Issue's history", error);
      });
    if (!Array.isArray(answer.data)) {
      throw malformed("list");
    }
    found.push(...answer.data.map(fields));
    if (answer.data.length < perPage) {
      return found;
    }
  }
  const message = "The Issue's history is too long to read here; answer it on GitHub";
  throw new WorkerError(409, "ISSUE_HISTORY_TOO_LONG", message);
}

/** The Issue's comments, oldest first; with `since`, those updated after it. */
async function readComments(
  deps: GitHubDeps,
  token: string,
  target: Target,
  since?: string,
): Promise<Comment[]> {
  const query = since === undefined ? "" : `?since=${encodeURIComponent(since)}`;
  const path = `${issuePath(target)}/comments${query}`;
  return (await list(deps, token, path, maxCommentPages)).map((item) => {
    const user = fields(item.user);
    return {
      id: Number(item.id),
      url: textOf(item.html_url),
      body: textOf(item.body),
      login: textOf(user.login),
      userId: Number(user.id),
      createdAt: textOf(item.created_at),
      updatedAt: textOf(item.updated_at),
    };
  });
}

/** When `pending` was last removed, or null. */
async function lastUnlabeled(deps: GitHubDeps, token: string, target: Target) {
  const events = await list(
    deps, token, `${issuePath(target)}/events`, maxEventPages);
  const times = events
    .filter((event) => event.event === "unlabeled" &&
      textOf(fields(event.label).name).toLowerCase() === "pending")
    .map((event) => textOf(event.created_at))
    .sort((a, b) => Date.parse(a) - Date.parse(b));
  return times.at(-1) ?? null;
}

/** Whether a comment is one of Nibfin's own: a bare marker other than a decision. */
function isNibfinComment(text: string): boolean {
  const first = text.split("\n")[0].trim();
  const key = /^<!-- nibfin:([a-z0-9][a-z0-9-]*) -->$/.exec(first)?.[1];
  return key !== undefined && key !== "decision";
}

/**
 * The newest comment created after `since` that has an author, is not empty and is not
 * Nibfin's. Its author's write access is not read, which can only report a person's
 * own decision as not the newest.
 */
function candidate(comments: readonly Comment[], since: string) {
  const after = Date.parse(since);
  return comments
    .filter((comment) => {
      const text = normalize(comment.body);
      return Date.parse(comment.createdAt) > after && comment.login !== "" &&
        text !== "" && !isNibfinComment(text);
    })
    .sort((a, b) =>
      Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.id - b.id)
    .at(-1);
}

const describe = ({ id, url, login, body }: Comment): Newest =>
  ({ id, url, author: login, option: parseDecision(normalize(body)) ?? null });

/** `pendingDigest` of the repair stage, computed with Web Crypto. */
export async function causeDigest(body: string): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body));
  return [...new Uint8Array(hash).subarray(0, 8)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

/** What an Issue's state is computed from. */
export interface History {
  /** Whether the Issue has `pending`. */
  pending: boolean;
  /** The Issue's comments, oldest first. */
  comments: readonly Comment[];
  /** When `pending` was last removed, or null. */
  unlabeledAt: string | null;
  /** Whether a comment was written by the App's bot account. */
  isNibfin: (comment: Comment) => boolean;
}

/** The state of an Issue by Core's reader rule over the repair record (R9.52, R4.49). */
export async function exclusionState(
  { pending, comments, unlabeledAt, isNibfin }: History,
) {
  const view = {
    state: null as RepairStatus | null,
    reason: "",
    category: "",
    done: "",
    advice: "",
    evidence: "",
    options: [] as Option[],
    steps: [] as Step[],
    bug_report: null as BugReport | null,
    record: null as Exclusion["record"],
    cause: null as Exclusion["cause"],
    newest: null as Newest | null,
  };
  const found = {
    view,
    latest: undefined as Snapshot["latest"],
    since: "",
    uncovered: undefined as Uncovered | undefined,
  };
  if (!pending) {
    return found;
  }
  // The list is oldest first, so the first match is Nibfin's oldest (R4.34).
  const marked = (key: string) => comments.find((comment) =>
    isNibfin(comment) && comment.body.startsWith(`<!-- nibfin:${key} -->`));
  const cause = currentCause(
    [pendingCommentKey, scopeRequestCommentKey].map((key) => {
      const comment = marked(key);
      return comment === undefined ? undefined : { key, ...comment };
    }),
    unlabeledAt,
  );
  view.cause = cause === null ? null : { key: cause.key, url: cause.url };
  const record = marked(repairCommentKey);
  const state = record === undefined ? undefined : parseRepairRecord(record.body);
  const input = {
    hasPendingLabel: true,
    pendingComment: cause,
    lastUnlabeledPendingAt: unlabeledAt,
    record: state,
  };
  if (
    record === undefined || state === undefined || !isPendingCurrent(input) ||
    !recordCovers(input, await causeDigest(cause!.body))
  ) {
    view.state = "needs-person";
    view.reason = cause === null ? noCauseReason : noRecordReason;
    if (cause !== null) {
      found.uncovered = { fixFirst: isFixFirstCode(readCause(cause).code) };
      // Only a record strictly earlier than the comment can be said to precede it.
      if (
        record !== undefined && state !== undefined &&
        Date.parse(record.updatedAt) < Date.parse(cause.updatedAt)
      ) {
        found.uncovered.older = olderRecord(record, state.status);
      }
    }
    return found;
  }
  const text = parseRecordText(record.body);
  view.state = state.status === "waiting-for-choice" && !validOptions(text.options)
    ? "needs-person"
    : state.status;
  view.reason = text.reason || "See the repair record";
  view.category = text.category;
  view.done = text.done;
  view.advice = text.advice;
  view.evidence = text.evidence;
  view.options = view.state === "waiting-for-choice" ? text.options : [];
  view.steps = view.state === "needs-person" ? text.steps : [];
  view.bug_report = view.state === "needs-person" ? text.bug_report : null;
  view.record = {
    id: record.id,
    url: record.url,
    for: state.for,
    ref: `${record.id}:${state.for}`,
  };
  const newest = candidate(comments, record.updatedAt);
  view.newest = newest === undefined ? null : describe(newest);
  const latest = newest && { text: normalize(newest.body), userId: newest.userId };
  return { ...found, latest, since: record.updatedAt };
}

async function snapshot(
  deps: GitHubDeps,
  config: Config,
  token: string,
  target: Target,
): Promise<Snapshot> {
  const issue = await readIssue(deps, token, target);
  const user = await userOf(deps, token);
  const access = await repoAccess(deps, token, target.repo);
  const bot = `${await appSlug(deps, config)}[bot]`;
  const unlabeled = await lastUnlabeled(deps, token, target);
  const comments = await readComments(deps, token, target);
  const { view, latest, since, uncovered } = await exclusionState({
    pending: issue.pending,
    comments,
    unlabeledAt: unlabeled,
    isNibfin: (comment) => comment.login === bot,
  });
  return {
    view: {
      repo: target.repo,
      issue: target.issue,
      ...issue,
      ...view,
      you: { login: user.login, can_answer: access?.writable === true },
    },
    userId: user.id,
    latest,
    since,
    uncovered,
  };
}

/** The exclusion state of an Issue (R9.52, R9.53, R9.55). */
export async function readExclusion(
  deps: GitHubDeps,
  config: Config,
  token: string,
  target: Target,
): Promise<Exclusion> {
  return (await snapshot(deps, config, token, target)).view;
}

/** `readExclusion` with what the MCP tool alone says of an uncovered stop. */
export async function readExclusionForTool(
  deps: GitHubDeps,
  config: Config,
  token: string,
  target: Target,
): Promise<{ view: Exclusion; uncovered: Uncovered | undefined }> {
  return snapshot(deps, config, token, target);
}

const replyInvalid = (message: string) =>
  new WorkerError(400, "REPLY_INVALID", message);

/** The comment `decision` posts; a reply is trimmed, and refused when Core skips it. */
function decisionBody(decision: Decision): string {
  if ("option" in decision) {
    return `${formatDecision(decision.option)}\nChose option ${decision.option}.`;
  }
  const body = decision.reply.trim();
  if (body === "") {
    throw replyInvalid("The reply is empty; write the decision in your own words");
  }
  if (isMachineComment(normalize(body))) {
    throw replyInvalid("Nibfin skips a reply that starts with a tool's hidden marker");
  }
  return body;
}

/** Whether a comment with `text` already is `decision`. */
const same = (decision: Decision, body: string, text: string) =>
  "option" in decision
    ? parseDecision(text) === decision.option
    : text === normalize(body);

/** Refuses an answer that must not be written (R9.54–R9.56). */
function checkAnswer(view: Exclusion, decision: Decision, ref?: string): void {
  if (!view.pending) {
    throw new WorkerError(409, "NOT_PENDING", "The Issue has no `pending` label");
  }
  if (!view.you.can_answer) {
    const message = "Answering needs write permission on the repository";
    throw new WorkerError(403, "WRITE_PERMISSION_REQUIRED", message);
  }
  if (view.state !== "waiting-for-choice") {
    const doing = view.state === "repairing"
      ? "being repaired by Nibfin"
      : "waiting for a person to act";
    const message = `The Issue is ${doing}, not waiting for a choice: ${view.reason}`;
    throw new WorkerError(409, "NOT_WAITING_FOR_CHOICE", message);
  }
  if (ref !== undefined && ref !== view.record!.ref) {
    const message = "The repair record changed; read the Issue again";
    throw new WorkerError(409, "RECORD_CHANGED", message);
  }
  if ("option" in decision && !view.options.some((o) => o.number === decision.option)) {
    const listed = view.options.map((o) => o.number).join(", ");
    const recommended = view.options.find((o) => o.recommended)!.number;
    const message = `${decision.option} is not an option; the options are ${listed} ` +
      `(recommended: ${recommended})`;
    throw new WorkerError(400, "OPTION_UNKNOWN", message);
  }
}

const said = (newest: Newest | null) =>
  newest === null
    ? "no decision"
    : `${newest.option === null ? "a reply" : `option ${newest.option}`} by ` +
      newest.author;

/** What an answer would change, without writing anything (R5.21, R14.3). */
export async function previewExclusion(
  deps: GitHubDeps,
  config: Config,
  token: string,
  target: Target,
  decision: Decision,
) {
  const body = decisionBody(decision);
  const { view, userId, latest } = await snapshot(deps, config, token, target);
  checkAnswer(view, decision);
  const number = parseDecision(normalize(body));
  const option = view.options.find((o) => o.number === number);
  const after = option === undefined ? "a reply" : `option ${option.number}`;
  const label = (name: string) =>
    ({ item: name, current: "present", after: "removed", no_change: false });
  return {
    repo: view.repo,
    issue: view.issue,
    url: view.url,
    title: view.title,
    reason: view.reason,
    ref: view.record!.ref,
    changes: [
      {
        item: "decision",
        current: said(view.newest),
        after: `${after} by ${view.you.login}`,
        comment: body,
        ...(option === undefined ? {} : { option_title: option.title }),
        no_change: latest !== undefined && latest.userId === userId &&
          same(decision, body, latest.text),
      },
      ...(view.paused ? [label("pause")] : []),
      label("pending"),
    ],
  };
}

/** Posts the decision comment once; a retry first looks for it (R4.38). */
async function postDecision(
  deps: GitHubDeps,
  token: string,
  target: Target,
  decision: Decision,
  body: string,
  { userId, since }: Snapshot,
) {
  // The user's comment an earlier attempt left, when its answer was lost.
  let found: { id: number; html_url: string } | undefined;
  const done = async () => {
    const newest = candidate(await readComments(deps, token, target, since), since);
    if (
      newest !== undefined && newest.userId === userId &&
      same(decision, body, normalize(newest.body))
    ) {
      found = { id: newest.id, html_url: newest.url };
    }
    return found !== undefined;
  };
  const path = `${issuePath(target)}/comments`;
  const request = { method: "POST", path, auth: token, body: { body }, done };
  const answer = await call(deps, request).catch((error: unknown) => {
    throw error instanceof WorkerError
      ? error
      : unavailable("Writing the decision comment", error);
  });
  const { id, html_url: url } = found ?? fields(answer.data);
  if (typeof id !== "number") {
    throw malformed("comment");
  }
  return { id, url: textOf(url) };
}

/** Removes a label; one that is already gone is as asked (R4.39). */
async function removeLabel(
  deps: GitHubDeps,
  token: string,
  target: Target,
  name: string,
) {
  const path = `${issuePath(target)}/labels/${name}`;
  await call(deps, { method: "DELETE", path, auth: token }, true)
    .catch((error: unknown) => {
      throw unavailable(`Removing ${name}`, error);
    });
}

/**
 * Writes the decision comment unless the user's own newest comment already is this
 * decision, removes `pause` and `pending` as `resume` does (R5.51, R9.54) and reads
 * both back. `pending` goes last: Core takes the comments up to its removal.
 */
export async function answerExclusion(
  deps: GitHubDeps,
  config: Config,
  token: string,
  target: Target,
  { ref, decision }: { ref: string; decision: Decision },
) {
  const body = decisionBody(decision);
  const found = await snapshot(deps, config, token, target);
  const { view, userId, latest, since } = found;
  checkAnswer(view, decision, ref);
  const mine = latest !== undefined && latest.userId === userId &&
    same(decision, body, latest.text);
  const comment = mine
    ? { id: view.newest!.id, url: view.newest!.url }
    : await postDecision(deps, token, target, decision, body, found);
  const removed = [...(view.paused ? ["pause"] : []), "pending"];
  for (const name of removed) {
    await removeLabel(deps, token, target, name);
  }
  const labels = await readIssue(deps, token, target);
  const newest = candidate(await readComments(deps, token, target, since), since);
  const remaining = [
    ...(labels.paused ? ["pause"] : []),
    ...(labels.pending ? ["pending"] : []),
  ];
  return {
    written: !mine,
    comment,
    labels_removed: removed,
    read_back: {
      decision: {
        confirmed: newest !== undefined && newest.id === comment.id &&
          newest.userId === userId && same(decision, body, normalize(newest.body)),
        newest: newest === undefined ? null : describe(newest),
      },
      labels: { confirmed: remaining.length === 0, remaining },
    },
  };
}

/** `value` as `owner/name`, or undefined. */
export function repoOf(value: unknown): string | undefined {
  const [owner, name, ...rest] = textOf(value).split("/");
  if (name === undefined || rest.length > 0) {
    return undefined;
  }
  try {
    return repoName(owner, name);
  } catch {
    return undefined;
  }
}

export const isNumber = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 1;

/** `GET /exclusion?repo=<owner>/<name>&issue=<n>`. */
export async function exclusionRead(
  deps: GitHubDeps,
  config: Config,
  request: Request,
): Promise<Response> {
  const token = userToken(request);
  const params = new URL(request.url).searchParams;
  const keys = [...params.keys()].sort().join();
  const repo = repoOf(params.get("repo"));
  const number = params.get("issue") ?? "";
  const issue = /^[1-9][0-9]*$/.test(number) ? Number(number) : undefined;
  if (keys !== "issue,repo" || repo === undefined || !isNumber(issue)) {
    const message = "Ask with one repo=<owner>/<name> and one issue=<number>";
    throw new WorkerError(400, "QUERY_INVALID", message);
  }
  return json(200, await readExclusion(deps, config, token, { repo, issue }));
}

/** `POST /exclusion` `{repo, issue, ref, option}` or `{repo, issue, ref, reply}`. */
export async function exclusionAnswer(
  deps: GitHubDeps,
  config: Config,
  request: Request,
): Promise<Response> {
  const token = userToken(request);
  const { repo: asked, issue, ref, option, reply } = await readBody(request);
  const repo = repoOf(asked);
  const decision = option === undefined && typeof reply === "string"
    ? { reply }
    : reply === undefined && isNumber(option) ? { option } : undefined;
  if (
    repo === undefined || !isNumber(issue) || typeof ref !== "string" ||
    decision === undefined
  ) {
    const message = "Send repo, issue, ref and either an option or a reply";
    throw new WorkerError(400, "BODY_INVALID", message);
  }
  const target = { repo, issue };
  const answered = await answerExclusion(
    deps, config, token, target, { ref, decision });
  return json(200, answered);
}
