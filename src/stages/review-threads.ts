// What the review and Deliver stages make of a pull request's review threads. Only
// counted comments (the actor's and write-capable accounts') take part in any rule.
import {
  type ActingClient,
  isCountedComment,
  readReviewThreads,
  type Repo,
  replyToThread,
  resolveThread,
  type ReviewThread,
  type ThreadComment,
  threadReplyMarker,
} from "../github/index.ts";
import { fenced } from "./prompt.ts";

/** A review thread with what Nibfin reads from its counted comments. */
export interface StageThread extends ReviewThread {
  counted: ThreadComment[];
  /** Whether the actor replied in it, resolved or not. */
  replied: boolean;
  /** Unresolved, and its last counted comment is the actor's reply: resolve it. */
  answered: boolean;
  /** Unresolved, not answered, with a counted comment from somebody else. */
  finding: boolean;
}

/** The reply the Writer proposes for one thread. */
export interface ThreadReply {
  thread: string;
  reply: string;
}

export async function readThreads(
  client: ActingClient,
  repo: Repo,
  number: number,
): Promise<StageThread[]> {
  const own = (comment: ThreadComment) => comment.author === client.actor.login;
  const marked = (comment: ThreadComment) =>
    own(comment) && comment.body.startsWith(threadReplyMarker);
  const threads: StageThread[] = [];
  for (const thread of await readReviewThreads(client, repo, number)) {
    const counted: ThreadComment[] = [];
    for (const comment of thread.comments) {
      if (await isCountedComment(client, repo, comment)) {
        counted.push(comment);
      }
    }
    const last = counted.at(-1);
    const answered = !thread.isResolved && last !== undefined && marked(last);
    const finding =
      !thread.isResolved && !answered && counted.some((comment) => !own(comment));
    const replied = counted.some(marked);
    threads.push({ ...thread, counted, replied, answered, finding });
  }
  return threads;
}

/** The threads that count as review findings. */
export function findingsOf(threads: readonly StageThread[]): StageThread[] {
  return threads.filter((thread) => thread.finding);
}

/**
 * Whether the threads answer a writer's request for changes: the actor replied in at
 * least one thread of that review, and none of its threads is a finding.
 */
export function isAnsweredReview(
  threads: readonly StageThread[],
  reviewId: number,
): boolean {
  const own = threads.filter((thread) => thread.review?.id === String(reviewId));
  return own.some((thread) => thread.replied) && !own.some((thread) => thread.finding);
}

const linePrefix = "Review threads: ";

/**
 * The line of a `review` comment that sends threads back: the id of the last counted
 * comment of each finding, so a newer comment or a resolved thread shows.
 */
export function threadsLine(findings: readonly StageThread[]): string {
  return linePrefix + findings.map((thread) => thread.counted.at(-1)!.id).join(", ");
}

/**
 * The comment ids a `review` comment lists. Only its header, the lines before the
 * first blank one, is read: the text below can quote a reviewer.
 */
function listedComments(body: string): string[] | undefined {
  const header = body.split(/\r?\n\r?\n/)[0].split(/\r?\n/);
  const line = header.find((candidate) => candidate.startsWith(linePrefix));
  return line?.slice(linePrefix.length).trim().split(", ");
}

/**
 * Whether a current `review` comment still asks for its fix. One without the threads
 * line always does. One with it does while a listed comment is still the last counted
 * comment of a finding.
 */
export async function asksForFix(
  client: ActingClient,
  repo: Repo,
  number: number,
  body: string,
): Promise<boolean> {
  const listed = listedComments(body);
  if (listed === undefined) {
    return true;
  }
  const findings = findingsOf(await readThreads(client, repo, number));
  return findings.some((thread) => listed.includes(thread.counted.at(-1)!.id));
}

function where(thread: ReviewThread): string {
  return thread.line === null ? thread.path : `${thread.path}:${thread.line}`;
}

/**
 * The findings as the pull request's `review` comment lists them. The thread texts
 * are on the same pull request already and are not copied, so nobody is mentioned
 * again. Logins are in backticks without `@`.
 */
export function threadList(findings: readonly StageThread[]): string {
  const lines = findings.map((thread) => {
    const last = thread.counted.at(-1)!;
    return `- \`${where(thread)}\` by \`${last.author}\`: ${last.url}`;
  });
  return `Unresolved review threads:\n\n${lines.join("\n")}`;
}

/** The threads with their counted comments, as the Writer and Acceptor read them. */
export function threadDetails(threads: readonly StageThread[]): string {
  const reviews = new Set<string>();
  const parts = threads.map((thread) => {
    const outdated = thread.isOutdated ? " (outdated)" : "";
    const lines = [
      `### Thread \`${thread.id}\``,
      `Location: \`${where(thread)}\`${outdated}\nURL: ${thread.comments[0].url}`,
    ];
    const { review } = thread;
    const topCounts = thread.counted[0]?.id === thread.comments[0].id;
    if (topCounts && review !== null && review.body.trim() !== "") {
      if (!reviews.has(review.id)) {
        reviews.add(review.id);
        lines.push(`Text of its review:\n\n${fenced(review.body)}`);
      }
    }
    for (const comment of thread.counted) {
      lines.push(`Comment by \`${comment.author}\`:\n\n${fenced(comment.body)}`);
    }
    const left = thread.comments.length - thread.counted.length;
    if (left > 0) {
      lines.push(`${left} comment(s) from accounts without write access are left out.`);
    }
    return lines.join("\n\n");
  });
  return parts.join("\n\n");
}

/** Resolves every answered thread; returns how many there were. */
export async function resolveAnswered(
  client: ActingClient,
  threads: readonly StageThread[],
): Promise<number> {
  const answered = threads.filter((thread) => thread.answered);
  for (const thread of answered) {
    await resolveThread(client, thread.id);
  }
  return answered.length;
}

/** What a passed Deliver `review` fix has to settle on the pull request. */
export interface Settlement {
  number: number;
  /** The findings the Writer was given, as they were then. */
  handed: readonly StageThread[];
  /** The replies of the passed round. */
  replies: readonly ThreadReply[];
}

/**
 * Posts the replies and resolves the handed-over and answered threads, read now. A
 * handed-over thread with a counted comment of somebody else that the Writer did not
 * see is left open.
 */
export async function settleThreads(
  client: ActingClient,
  repo: Repo,
  { number, handed, replies }: Settlement,
  log: (line: string) => void,
): Promise<void> {
  for (const thread of await readThreads(client, repo, number)) {
    const given = handed.find((candidate) => candidate.id === thread.id);
    if (thread.isResolved || (given === undefined && !thread.answered)) {
      continue;
    }
    if (given !== undefined) {
      const seen = new Set(given.counted.map((comment) => comment.id));
      const unseen = thread.counted.some(
        (comment) => comment.author !== client.actor.login && !seen.has(comment.id),
      );
      if (unseen) {
        log(`Leaving ${thread.comments[0].url} open: it has a new comment`);
        continue;
      }
      const reply = replies.find((candidate) => candidate.thread === thread.id);
      if (reply !== undefined) {
        await replyToThread(client, repo, number, thread, reply.reply);
      }
    }
    await resolveThread(client, thread.id);
    log(`Resolved ${thread.comments[0].url}`);
  }
}
