import { watch } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  type ActingClient,
  deriveStage,
  ensurePullRequest,
  findMarkedComment,
  freshReads,
  type IssueRef,
  readIssueSnapshot,
  reporting,
  type Repo,
  type Stage,
  upsertMarkedComment,
} from "../github/index.ts";
import { removedAfter } from "../agent/commands.ts";
import {
  defaultStageDeps,
  issueOf,
  prepareStageJob,
  runStageAgent,
  type StageDeps,
  type StageJob,
} from "./agent.ts";
import { baseMovedDefect, describeNewBaseCommits } from "./base-moved.ts";
import { closingMessages } from "./closing-keywords.ts";
import type { JobContext } from "./context.ts";
import { type Eligibility, readEligibility } from "./deliver-eligibility.ts";
import {
  acceptorSections,
  type DeliverSources,
  readDeliverSources,
  type RebasedFrom,
  writerSections,
} from "./deliver-prompts.ts";
import {
  acceptorRole,
  defaultAcceptorResult,
  defaultWriterResult,
  parseAcceptorResult,
  parseWriterResult,
  type WriterResult,
  writerRole,
} from "./deliver-roles.ts";
import {
  finishShapeReport,
  ineligibleNextAction,
  reportWrongShape,
} from "./deliver-shape-wrong.ts";
import { StageError } from "./errors.ts";
import { describeFix } from "./fix-context.ts";
import {
  acceptedHead,
  checkedOutBranch,
  commitsAhead,
  coveredGitRunner,
  diffAgainstBase,
  fetchWorkspaceBranch,
  Git,
  githubRemoteUrl,
  type GitRunner,
  messagesAhead,
  prepareBranch,
  refDirectory,
  refreshBase,
  refFormat,
  unchangedSince,
} from "./git.ts";
import {
  type NextAction,
  noNextAction,
  writeNextAction,
  writeNextActionAfterFailure,
} from "./next.ts";
import { type Progress, trackProgress } from "./progress.ts";
import { fenced } from "./prompt.ts";
import {
  isUnprotected,
  protectedChanges,
  protectedPathError,
  protectedPaths,
  type ProtectedSet,
  workingTreeChanges,
} from "./protected-paths.ts";
import { BranchPusher } from "./push.ts";
import { type RefWatcher, watchRefDirectory } from "./ref-watcher.ts";
import {
  findingsOf,
  readThreads,
  settleThreads,
  type StageThread,
  type ThreadReply,
} from "./review-threads.ts";

/** The comment key of the report a blocked Deliver run leaves on the Issue. */
export const deliverBlockedCommentKey = "deliver-blocked";

const blockedResolvedBody =
  "Resolved: the delivery passed Accept and has a pull request.";

/** How often, and how far apart, publishing reads whether GitHub computed `mergeable`. */
export const mergeableReads = 5;
export const mergeableDelayMs = 3000;

/** What the Deliver stage calls out to, beyond the harness; tests replace each. */
export interface DeliverDeps extends StageDeps {
  runGit: GitRunner;
  remoteUrl: (repo: Repo) => string;
  watch: typeof watch;
  /** Where Core creates its own push repository, outside the workspace. */
  coreRepoParent: string;
  /** Waits `ms` milliseconds between mergeability reads. */
  wait: (ms: number) => Promise<void>;
}

export const defaultDeliverDeps: DeliverDeps = {
  ...defaultStageDeps,
  runGit: coveredGitRunner,
  remoteUrl: githubRemoteUrl,
  watch,
  coreRepoParent: tmpdir(),
  wait: (ms) => delay(ms),
};

type Eligible = Extract<Eligibility, { eligible: true }>;

/** Ends the run without writing: the Issue is not (or no longer) eligible. */
class Ineligible extends Error {
  /** The re-read that found the Issue ineligible. */
  readonly eligibility: Eligibility;

  constructor(eligibility: Eligibility) {
    super("The Issue is no longer eligible");
    this.eligibility = eligibility;
  }
}

/** The Writer's report that the Shape it was given is wrong. */
interface ShapeReport {
  version: string;
  reason: string;
}

/** One Deliver run on one branch: the Writer and Accept rounds, pushes and the PR. */
class DeliverRun {
  readonly job: StageJob;
  readonly deps: DeliverDeps;
  readonly git: Git;
  readonly issue: IssueRef;
  readonly base: string;
  readonly eligible: Eligible;
  readonly fix: string | undefined;
  /** The review threads a `review` fix hands to the Writer. */
  readonly threads: readonly StageThread[];
  /** The replies the Writer proposed last, and those of the last passed round. */
  replies: readonly ThreadReply[] = [];
  passedReplies: readonly ThreadReply[] = [];
  /** The protected paths, from the base checkout before the branch was checked out. */
  readonly protectedSet: ProtectedSet;
  readonly pusher: BranchPusher;
  readonly progress: Progress;
  /** The remote head when the run started; a push changes it. */
  readonly startHead: string | undefined;
  /**
   * The head an Acceptor passed before the branch was rebased: set when the base
   * moved after a pass (with the new base commits), or at the start of a conflict fix
   * (the open PR's head, which Core pushed only after a pass; the fix context lists
   * the base commits).
   */
  accepted: RebasedFrom | undefined;
  /** The last re-read that found the Issue no longer eligible. */
  lastCheck: Eligibility | undefined;

  constructor(options: {
    job: StageJob;
    deps: DeliverDeps;
    git: Git;
    base: string;
    eligible: Eligible;
    fix: string | undefined;
    threads: readonly StageThread[];
    remoteHead: string | undefined;
    accepted: RebasedFrom | undefined;
    protectedSet: ProtectedSet;
    progress: Progress;
  }) {
    this.accepted = options.accepted;
    this.progress = options.progress;
    this.startHead = options.remoteHead;
    this.job = options.job;
    this.deps = options.deps;
    this.git = options.git;
    this.base = options.base;
    this.eligible = options.eligible;
    this.fix = options.fix;
    this.threads = options.threads;
    this.protectedSet = options.protectedSet;
    this.issue = issueOf(options.job.context);
    this.pusher = new BranchPusher({
      git: options.git,
      base: options.base,
      branch: this.branch,
      protectedSet: options.protectedSet,
      remoteHead: options.remoteHead,
      beforePush: () => this.stillEligible(),
      afterPush: () => freshReads(this.job.client),
      log: options.deps.log,
    });
  }

  get branch(): string {
    return this.eligible.branch;
  }

  get context(): JobContext {
    return this.job.context;
  }

  /** Whether the run wrote to GitHub or pushed. */
  get progressed(): boolean {
    return this.progress.progressed || this.pusher.remoteHead !== this.startHead;
  }

  /** Re-reads GitHub: the Issue must still be eligible for this reason and branch. */
  async stillEligible(): Promise<boolean> {
    freshReads(this.job.client);
    const now = await readEligibility(this.job.client, this.context, this.deps.wait);
    if (now.eligible && now.branch === this.branch) {
      return true;
    }
    const where = now.eligible ? `on ${now.branch}` : now.description;
    this.deps.log(`The Issue is no longer eligible (${where}); stopping without writing`);
    this.lastCheck = now;
    return false;
  }

  /** Re-checks eligibility; ends the run (`Ineligible`) when it no longer holds. */
  async requireEligible(): Promise<void> {
    if (!(await this.stillEligible())) {
      throw new Ineligible(this.lastCheck!);
    }
  }

  async sources(): Promise<DeliverSources> {
    const url = this.eligible.snapshot.issue.url;
    const sources = await readDeliverSources(this.job.client, this.issue, url);
    if (sources === undefined) {
      return this.block("Deliver stage", "The Issue has no approved Shape comment.");
    }
    return sources;
  }

  /** Reports a blocked run on the Issue and stops with `STAGE_BLOCKED`. */
  async block(title: string, reason: string): Promise<never> {
    const body = `The delivery is blocked (${title}).\n\n${reason}`;
    const { client } = this.job;
    const key = deliverBlockedCommentKey;
    const blocked = (where: string) =>
      new StageError("STAGE_BLOCKED", `${title} returned blocked${where}:\n${reason}`);
    const comment = await reporting(blocked(""), () =>
      upsertMarkedComment(client, this.issue, key, body));
    const { progressed } = this;
    const { log } = this.deps;
    await writeNextActionAfterFailure(this.context, noNextAction, progressed, log);
    throw blocked(` (${comment.url})`);
  }

  /** Watches the branch ref while the Writer runs, if the ref backend allows it. */
  async startWatcher(): Promise<RefWatcher | undefined> {
    if ((await refFormat(this.git)) === "reftable") {
      this.deps.log(
        "The workspace uses the reftable ref backend: progress is saved by the " +
          "final push only",
      );
      return undefined;
    }
    const directory = await refDirectory(this.git, this.branch);
    const onEvent = () => void this.pusher.request();
    return watchRefDirectory(directory, onEvent, this.deps);
  }

  /**
   * One Writer run; on a branch without an open PR its commits are pushed. Returns
   * the Writer's report when it finds the Shape it was given wrong.
   */
  async write(
    round: number,
    defects: readonly string[] | undefined,
  ): Promise<ShapeReport | undefined> {
    this.deps.log(`Round ${round}: ${writerRole.title}`);
    const sources = await this.sources();
    const sections = writerSections({
      delivery: this.eligible.snapshot.delivery,
      checks: this.job.config.checks,
      sources,
      issue: this.context.issue,
      base: this.base,
      branch: this.branch,
      openPullUrl: this.eligible.openPull?.url,
      fix: this.fix,
      defects,
      replies: this.replies.length === 0 ? undefined : this.repliesText(),
    });
    const saving = this.eligible.openPull === undefined;
    const watcher = saving ? await this.startWatcher() : undefined;
    // What the Writer's work needs before any result is read: its commits pushed
    // (on a branch without an open PR) and the Issue still eligible.
    const settle = async () => {
      if (saving) {
        await this.pusher.flush();
      }
      this.requireActive();
    };
    let result: WriterResult;
    try {
      const defaults = defaultWriterResult;
      const options = { beforeRetry: settle };
      const ids = this.threads.map((thread) => thread.id);
      const check = (value: unknown) => parseWriterResult(value, ids);
      const role = writerRole;
      result = await runStageAgent(this.job, role, sections, defaults, check, options);
    } catch (error) {
      watcher?.close();
      // An invalid result still saves the work first, so a push failure or an
      // ineligible Issue is reported as the root cause. A closed Issue met here keeps
      // the Writer's error for the Job log.
      await reporting(error, async () => {
        if (error instanceof StageError && error.code === "STAGE_RESULT_INVALID") {
          await settle();
        } else if (saving) {
          await this.pusher.request();
        }
      });
      throw error;
    }
    watcher?.close();
    await settle();
    if (result.outcome === "blocked") {
      return this.block(writerRole.title, result.reason);
    }
    if (result.outcome === "shape-wrong") {
      return { version: sources.shapeVersion, reason: result.reason };
    }
    this.replies = result.replies;
    await this.requireCommittedWork();
    return undefined;
  }

  /** The proposed reply, or its absence, for each handed-over thread. */
  repliesText(): string {
    const lines = this.threads.map((thread) => {
      const proposed = this.replies.find((reply) => reply.thread === thread.id);
      const text = proposed === undefined ? "(no reply)" : fenced(proposed.reply);
      return `Thread \`${thread.id}\`:\n\n${text}`;
    });
    return lines.join("\n\n");
  }

  /**
   * On a branch the run did not change, no thread can be fixed in the code, so each
   * one without a reply is a defect for the Writer.
   */
  async replyDefects(): Promise<string[] | undefined> {
    const missing = this.threads.filter(
      (thread) => !this.replies.some((reply) => reply.thread === thread.id),
    );
    if (missing.length === 0) {
      return undefined;
    }
    const head = (await this.git.run(["rev-parse", "HEAD"])).trim();
    if (head !== this.startHead) {
      return undefined;
    }
    const ids = missing.map((thread) => thread.id).join(", ");
    return [
      `The branch is unchanged, and these review threads have no reply: ${ids}. ` +
        "Commit a fix, or return a reply for each that says why no change is needed " +
        "(for a fix already on the branch, that it is there).",
    ];
  }

  requireActive(): void {
    if (this.pusher.halted) {
      throw new Ineligible(this.lastCheck!);
    }
  }

  /**
   * The Writer found the Shape wrong: when the Issue is still eligible, the report
   * goes on the Issue, `shaped` is removed, and the Shape stage is next.
   */
  async reportShape(report: ShapeReport): Promise<NextAction> {
    await this.requireEligible();
    const scope = { client: this.job.client, context: this.context, log: this.deps.log };
    return reportWrongShape(scope, report.version, report.reason);
  }

  /** The Writer must leave the branch checked out, clean and ahead of the base. */
  async requireCommittedWork(): Promise<void> {
    const branch = await this.git.probe(["symbolic-ref", "--quiet", "--short", "HEAD"]);
    if (branch.stdout.trim() !== this.branch) {
      const message = `The Writer left the workspace off ${this.branch}`;
      throw new StageError("STAGE_WORKSPACE_MODIFIED", message);
    }
    const status = await this.git.run(["status", "--porcelain", "--untracked-files=all"]);
    if (status.trim() !== "") {
      const message = `The Writer left uncommitted changes:\n${status.trimEnd()}`;
      throw new StageError("STAGE_WORKSPACE_MODIFIED", message);
    }
    if ((await commitsAhead(this.git, this.base)) === 0) {
      const message = `The Writer returned done without commits ahead of ${this.base}`;
      throw new StageError("STAGE_RESULT_INVALID", message);
    }
  }

  /** Commits that would close the Issue on merge are a defect for the Writer. */
  async closingDefects(): Promise<string[] | undefined> {
    const messages = closingMessages(
      await messagesAhead(this.git, this.base),
      this.issue,
    );
    if (messages.length === 0) {
      return undefined;
    }
    const subjects = messages.map((message) => message.split("\n")[0]);
    const { delivery } = this.eligible.snapshot;
    const early = delivery === "traditional" ? "before CD" : "without delivering it";
    return [
      `Commit messages ahead of ${this.base} contain a closing keyword for ` +
        `#${this.issue.number}, which would close the Issue ${early}: ` +
        `${subjects.join("; ")}. Reword them without a closing keyword.`,
    ];
  }

  /**
   * No Acceptor runs on a head that differs from `origin/<base>` on a protected
   * path, or on a working tree whose protected paths differ from that head (an
   * ignored file, or an edit hidden by index flags, that no diff or status shows
   * but rulesync and the Acceptor would still read). The head is fetched into Core's
   * repository and compared there, as before a push; the working tree is read from
   * the file system without trusting the workspace's index or Git config.
   */
  async requireUnprotected(): Promise<void> {
    const head = await fetchWorkspaceBranch(this.git, this.branch);
    const changes = await protectedChanges(this.git, this.base, head, this.protectedSet);
    const extra = await workingTreeChanges(
      this.git,
      this.git.workspace,
      head,
      this.protectedSet,
    );
    changes.changedOnBranch = [...new Set([...changes.changedOnBranch, ...extra])].sort();
    if (!isUnprotected(changes)) {
      throw protectedPathError(this.branch, this.base, changes);
    }
  }

  /** A fresh, read-only Acceptor on the current local diff. */
  async accept(round: number) {
    this.deps.log(`Round ${round}: ${acceptorRole.title}`);
    const sections = acceptorSections({
      delivery: this.eligible.snapshot.delivery,
      checks: this.job.config.checks,
      sources: await this.sources(),
      base: this.base,
      diff: await diffAgainstBase(this.git, this.base),
      accepted: this.accepted,
      fix: this.fix,
      replies: this.threads.length === 0 ? undefined : this.repliesText(),
    });
    const defaults = defaultAcceptorResult;
    const check = parseAcceptorResult;
    const role = acceptorRole;
    const verdict = await runStageAgent(this.job, role, sections, defaults, check);
    if (verdict.outcome === "blocked") {
      return this.block(acceptorRole.title, verdict.reason);
    }
    return verdict;
  }

  /**
   * After a pass: fetches `origin/<base>` again. When the head no longer contains it,
   * the base moved during the run: the defect asks the Writer to rebase onto it.
   */
  async baseMoved(): Promise<string | undefined> {
    const refreshed = await refreshBase(this.git, this.base);
    if (refreshed.contained) {
      return undefined;
    }
    this.deps.log(`origin/${this.base} moved to ${refreshed.head}; not publishing`);
    const { client } = this.job;
    const scope = { git: this.git, client, repo: this.context.repo, base: this.base };
    const baseCommits = await describeNewBaseCommits(scope);
    this.accepted = { ...(await acceptedHead(this.git, this.base)), baseCommits };
    return baseMovedDefect(this.base, refreshed.head, baseCommits);
  }

  /**
   * After a rebase of a passed head: whether every commit is unchanged since, so the
   * earlier pass stands and no Acceptor runs (the rebase met no conflict and the
   * Writer changed nothing else).
   */
  async rebasedUnchanged(round: number): Promise<boolean> {
    if (this.accepted === undefined) {
      return false;
    }
    if (!(await unchangedSince(this.git, this.base, this.accepted))) {
      return false;
    }
    this.deps.log(
      `Round ${round}: every commit is unchanged since the pass on ` +
        `${this.accepted.head}; no ${acceptorRole.title}`,
    );
    return true;
  }

  /**
   * Writer and Accept rounds until a fresh Acceptor passes (or a rebase leaves a
   * passed head's commits unchanged) on a head that contains the current base; no
   * round limit. Returns the next action when the Writer found the Shape wrong
   * instead.
   */
  async rounds(): Promise<NextAction | undefined> {
    let defects: readonly string[] | undefined;
    for (let round = 1; ; round += 1) {
      const report = await this.write(round, defects);
      if (report !== undefined) {
        return this.reportShape(report);
      }
      defects = (await this.closingDefects()) ?? (await this.replyDefects());
      if (defects === undefined) {
        await this.requireUnprotected();
        const unchanged = await this.rebasedUnchanged(round);
        const verdict = unchanged ? undefined : await this.accept(round);
        if (verdict?.outcome === "pass") {
          this.passedReplies = this.replies;
        }
        if (verdict === undefined || verdict.outcome === "pass") {
          const moved = await this.baseMoved();
          if (moved === undefined) {
            return undefined;
          }
          defects = [moved];
        } else {
          defects = verdict.defects;
        }
      }
      this.deps.log(
        `Round ${round}: defects\n${defects.map((d) => `- ${d}`).join("\n")}`,
      );
    }
  }

  /**
   * The stage after the pull request exists, read fresh until GitHub computed the
   * open PR's `mergeable` (at most `mergeableReads` reads); still unknown after that,
   * the CI rules apply.
   */
  async settledStage(): Promise<Stage> {
    const { client } = this.job;
    for (let read = 1; ; read += 1) {
      freshReads(client);
      const snapshot = await readIssueSnapshot(
        client,
        this.context.repo,
        this.issue.number,
      );
      const open = snapshot.branches.current.pullRequests.find(
        (pull) => pull.state === "open",
      );
      if (open?.mergeable !== null) {
        return deriveStage(snapshot);
      }
      if (read === mergeableReads) {
        this.deps.log(`GitHub has not computed the mergeability of ${open.url} yet`);
        return deriveStage(snapshot);
      }
      await this.deps.wait(mergeableDelayMs);
    }
  }

  /**
   * After a pass: re-checks eligibility, pushes what is pending (re-checking again
   * right before a push), then opens or reuses the pull request. A pull request that
   * conflicts with its base asks for the `conflict` fix.
   */
  async publish(): Promise<NextAction> {
    await this.requireEligible();
    await this.pusher.flush();
    this.requireActive();
    const { client } = this.job;
    const { title } = await this.sources();
    const pull = await ensurePullRequest(client, this.context.repo, {
      branch: this.branch,
      base: this.base,
      title: `${title} (#${this.issue.number})`,
      body: `Part of #${this.issue.number}`,
    });
    this.deps.log(`Pull request: ${pull.url}`);
    if (this.eligible.fix?.reason === "review") {
      freshReads(client);
      const settlement = {
        number: pull.number,
        handed: this.threads,
        replies: this.passedReplies,
      };
      await settleThreads(client, this.context.repo, settlement, this.deps.log);
    }
    const key = deliverBlockedCommentKey;
    if (await findMarkedComment(client, this.issue, key)) {
      await upsertMarkedComment(client, this.issue, key, blockedResolvedBody);
    }
    const stage = (await this.settledStage()).stage;
    if (stage === "conflict") {
      this.deps.log(`${pull.url} conflicts with ${this.base}; asking for a conflict fix`);
      return { stage: "deliver", reason: "conflict" };
    }
    return stage === "review" ? { stage: "review", reason: null } : noNextAction;
  }
}

async function startRun(
  context: JobContext,
  progress: Progress,
  deps: DeliverDeps,
  eligible: Eligible,
  coreRepo: string,
): Promise<DeliverRun> {
  const { client } = progress;
  const skills = [writerRole.skill, acceptorRole.skill];
  const job = await prepareStageJob(context, client, deps, skills);
  const git = new Git({
    workspace: context.workspace,
    coreRepo,
    remoteUrl: deps.remoteUrl(context.repo),
    token: context.tokens,
    run: deps.runGit,
  });
  const base = await checkedOutBranch(git);
  if (base === eligible.branch) {
    const message = "NIBFIN_WORKSPACE must have the base branch checked out";
    throw new StageError("STAGE_INPUT_INVALID", message);
  }
  // Read from the base checkout, the one whose `.nibfin/settings.json` the agents use.
  const protectedSet = await protectedPaths(job.config, context.workspace);
  const prepared = await prepareBranch(git, {
    base,
    branch: eligible.branch,
    actor: client.actor,
  });
  const fixOptions = {
    client,
    repo: context.repo,
    redact: (t: string) => git.redact(t),
    git,
    base,
  };
  const reviewed =
    eligible.fix?.reason === "review" ? eligible.fix.pullRequest.number : undefined;
  const threads =
    reviewed === undefined
      ? []
      : findingsOf(await readThreads(client, context.repo, reviewed));
  const fix =
    eligible.fix === undefined
      ? undefined
      : await describeFix(fixOptions, eligible.fix, threads);
  const conflict = eligible.fix?.reason === "conflict";
  const accepted = conflict ? await acceptedHead(git, base) : undefined;
  return new DeliverRun({
    job,
    deps,
    git,
    base,
    eligible,
    fix,
    threads,
    remoteHead: prepared.remoteHead,
    accepted,
    protectedSet,
    progress,
  });
}

/**
 * The Deliver stage: on an eligible Issue, a Writer implements (or fixes) the Shape on
 * the Issue's branch, Core pushes its commits, a fresh read-only Acceptor checks the
 * local diff, and only after a pass Core pushes what is pending and opens or reuses
 * the pull request. Returns the exit code; stops with `STAGE_BLOCKED`,
 * `STAGE_PUSH_REJECTED`, `STAGE_PROTECTED_PATH` or another coded error.
 *
 * Only one Writer works on an Issue: the Worker starts one job per Issue at a time,
 * and a started job stays started until its host acks it after the container exited,
 * or until the host has been offline past the Worker's limit and the job is taken
 * back, which counts as stopped (Proposal R3.44, R4.23, R4.36, R4.62). It does not
 * hold after a host is revoked: the Worker then requeues that host's started jobs
 * while their containers may still run, until their installation token expires (at
 * most an hour). Core sees no difference between such a requeued Deliver and a first
 * one, so it cannot confirm the previous Writer stopped in that case.
 */
export async function runDeliverStage(
  context: JobContext,
  actingClient: ActingClient,
  deps: DeliverDeps = defaultDeliverDeps,
): Promise<number> {
  const where = `${context.repo.owner}/${context.repo.repo}#${context.issue}`;
  const progress = trackProgress(actingClient);
  const { client } = progress;
  const scope = { client, context, log: deps.log };
  const eligibility = await readEligibility(client, context, deps.wait);
  let redo: NextAction | undefined;
  try {
    redo = await finishShapeReport(scope, eligibility);
  } catch (error) {
    const { progressed } = progress;
    await writeNextActionAfterFailure(context, noNextAction, progressed, deps.log);
    throw error;
  }
  if (redo !== undefined) {
    await writeNextAction(context, redo, progress.progressed);
    return 0;
  }
  if (!eligibility.eligible) {
    deps.log(`${where} is not at the deliver stage: ${eligibility.description}`);
    const next = await ineligibleNextAction(scope, eligibility, true);
    await writeNextAction(context, next, progress.progressed);
    return 0;
  }
  const coreRepo = await mkdtemp(join(deps.coreRepoParent, "nibfin-push-"));
  await removedAfter(deps.commands, coreRepo, async () => {
    let run: DeliverRun | undefined;
    try {
      run = await startRun(context, progress, deps, eligibility, coreRepo);
      const reported = await run.rounds();
      const next = reported ?? (await run.publish());
      await writeNextAction(context, next, run.progressed);
    } catch (error) {
      if (!(error instanceof Ineligible)) {
        throw error;
      }
      const next = await ineligibleNextAction(scope, error.eligibility, false);
      // Only a started run re-checks eligibility, so `run` is set here.
      await writeNextAction(context, next, run!.progressed);
    }
  });
  return 0;
}
