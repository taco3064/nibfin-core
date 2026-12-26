// The pre-merge recheck of after-merge verification (Proposal R3.59, R7.23): the pull
// request's head, rebased onto the newest base in the workspace and never pushed, must
// pass the commands the base's `.nibfin/settings.json` declares as `checks`. A head that
// passes alone but breaks the combined tree is caught here instead of on the base branch.
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { removedAfter } from "../agent/commands.ts";
import type { ByteSink } from "../agent/process.ts";
import { type NibfinConfig } from "../config/index.ts";
import { readSettingsAt } from "../config/delivery.ts";
import type { PullRequestState } from "../github/index.ts";
import { runDeclaredCommand } from "../verify/command.ts";
import { rebaseInstructions } from "./base-moved.ts";
import type { JobContext } from "./context.ts";
import { checkoutReviewedHead, Git, gitNullPath } from "./git.ts";
import { fenced } from "./prompt.ts";
import type { ReviewScope } from "./review-scope.ts";

/** The most output kept of one command, in characters. */
const outputLimit = 4000;
/**
 * The most output a send-back comment quotes in total, well below the size GitHub
 * accepts for a comment.
 */
const commentOutputLimit = 40_000;

/** One declared command that ran. */
export interface CheckRun {
  command: string;
  exitCode: number;
  /** The redacted end of its output. */
  output: string;
}

export type Combined =
  /** The base declares no `checks`: there is nothing to recheck. */
  | { outcome: "skip" }
  /** The checks pass, or each failing one also fails on the base alone. */
  | { outcome: "pass"; base: string }
  | { outcome: "fail"; base: string; rebased: CheckRun[]; baseRuns: CheckRun[] }
  /** The head does not rebase onto the base; `message` is Git's output. */
  | { outcome: "conflict"; message: string };

/** The `checks` that `.nibfin/settings.json` declares at `ref` (a commit or branch). */
export async function declaredChecks(
  scope: ReviewScope,
  ref: string,
): Promise<NibfinConfig & { checks: string[] } | undefined> {
  const config = await readSettingsAt(scope.client, scope.context.repo, ref);
  const { checks } = config;
  return checks === undefined ? undefined : { ...config, checks };
}

/**
 * Collects one command's output: each line is redacted, written to the Job log and
 * kept up to `outputLimit` characters from the end.
 */
export function outputCollector(
  redact: (text: string) => string,
  log: (line: string) => void,
) {
  let tail = "";
  const emit = (line: string) => {
    log(line);
    tail = `${tail}${line}\n`.slice(-outputLimit);
  };
  const streams: Array<() => void> = [];
  /** A sink for one of stdout or stderr, so their partial lines never mix. */
  const sink = (): ByteSink => {
    const decoder = new StringDecoder("utf8");
    let partial = "";
    streams.push(() => {
      const rest = redact(partial + decoder.end());
      if (rest !== "") {
        emit(rest);
      }
    });
    return {
      write(chunk) {
        partial += decoder.write(chunk);
        const lines = partial.split("\n");
        partial = lines.pop()!;
        lines.forEach((line) => emit(redact(line)));
        // A line without end is cut, keeping the part a token could still run into.
        if (partial.length > 2 * outputLimit) {
          const text = redact(partial);
          emit(text.slice(0, -outputLimit));
          partial = text.slice(-outputLimit);
        }
      },
    };
  };
  const end = () => {
    streams.forEach((flush) => flush());
    return tail.trimEnd();
  };
  return { sink, end };
}

/** Runs every command in order in the workspace, even after one fails. */
async function runChecks(
  scope: ReviewScope,
  context: JobContext,
  commands: readonly string[],
  entries: readonly string[],
  where: string,
): Promise<CheckRun[]> {
  const { log } = scope.deps;
  const runs: CheckRun[] = [];
  for (const command of commands) {
    log(`Check on ${where}: ${command}`);
    const output = outputCollector((text) => context.tokens.redact(text), log);
    const exitCode = await runDeclaredCommand({
      command,
      workspace: context.workspace,
      entries,
      env: process.env,
      stdout: output.sink(),
      stderr: output.sink(),
      commands: scope.deps.commands,
    });
    log(`Check on ${where} exited ${exitCode}: ${command}`);
    runs.push({ command, exitCode, output: output.end() });
  }
  return runs;
}

/** Drops what an earlier command left in the checkout; ignored files stay. */
async function cleanWorkspace(git: Git): Promise<void> {
  await git.run(["reset", "--quiet", "--hard"]);
  await git.run(["clean", "--quiet", "--force", "-d"]);
}

/**
 * Fetches the base and the pinned head through a new repository of Core's own, which
 * is removed before any command of the repository runs, so nothing those commands
 * write can reach an authenticated fetch. Leaves the head checked out detached.
 */
async function fetchHead(
  scope: ReviewScope,
  context: JobContext,
  base: string,
  head: string,
): Promise<Git> {
  const { deps } = scope;
  const coreRepo = await mkdtemp(join(deps.coreRepoParent, "nibfin-recheck-"));
  const git = new Git({
    workspace: context.workspace,
    coreRepo,
    remoteUrl: deps.remoteUrl(context.repo),
    token: context.tokens,
    run: deps.runGit,
  });
  await removedAfter(deps.commands, coreRepo, async () => {
    await cleanWorkspace(git);
    await checkoutReviewedHead(git, { base, head });
  });
  return git;
}

/**
 * Rebases the checked-out head onto `base` without pushing, under a local identity.
 * Returns Git's output when it fails, after aborting the rebase.
 */
async function rebaseLocally(git: Git, base: string): Promise<string | undefined> {
  const output = await git.probe([
    "-c",
    `core.hooksPath=${gitNullPath}`,
    "-c",
    "user.name=Nibfin",
    "-c",
    "user.email=nibfin@users.noreply.github.com",
    "-c",
    "commit.gpgSign=false",
    "rebase",
    base,
  ]);
  if (output.exitCode === 0) {
    return undefined;
  }
  await git.probe(["rebase", "--abort"]);
  return `${output.stdout}${output.stderr}`.trim();
}

/** Whether every command that failed on the rebased head also fails on the base. */
function baseFailsToo(rebased: readonly CheckRun[], base: readonly CheckRun[]) {
  return rebased.every((run, index) => run.exitCode === 0 || base[index].exitCode !== 0);
}

/**
 * Rechecks `head` rebased onto the newest head of the pull request's base. The
 * commands and tools are those of the settings at that base commit, never the pull
 * request's. They run in this Job's checkout, which has no installed dependencies
 * unless a command installs them.
 */
export async function recheckCombined(
  scope: ReviewScope,
  context: JobContext,
  pull: PullRequestState,
  head: string,
): Promise<Combined> {
  const { deps } = scope;
  if ((await declaredChecks(scope, pull.baseRef)) === undefined) {
    return { outcome: "skip" };
  }
  const git = await fetchHead(scope, context, pull.baseRef, head);
  const ref = `refs/remotes/origin/${pull.baseRef}`;
  const base = (await git.run(["rev-parse", "--verify", ref])).trim();
  const settings = await declaredChecks(scope, base);
  if (settings === undefined) {
    return { outcome: "skip" };
  }
  const message = await rebaseLocally(git, base);
  if (message !== undefined) {
    return { outcome: "conflict", message };
  }
  const entries = await deps.prepareTools(settings.tools, {
    workspace: context.workspace,
    cacheDir: context.toolCache,
  });
  const run = (where: string) =>
    runChecks(scope, context, settings.checks, entries, where);
  const rebased = await run(`${head} rebased onto ${base}`);
  if (rebased.every((check) => check.exitCode === 0)) {
    return { outcome: "pass", base };
  }
  await git.run(["checkout", "--quiet", "--force", "--detach", base]);
  await cleanWorkspace(git);
  const baseRuns = await run(`the base ${base}`);
  if (baseFailsToo(rebased, baseRuns)) {
    deps.log(
      `The failing checks also fail on \`${pull.baseRef}\` alone (${base}); ` +
        "merging, with both results above",
    );
    return { outcome: "pass", base };
  }
  return { outcome: "fail", base, rebased, baseRuns };
}

/** The failing commands of one side, each with the end of its output. */
function failureList(runs: readonly CheckRun[], limit: number): string {
  return runs
    .filter((run) => run.exitCode !== 0)
    .map((run) => {
      const output = run.output === "" ? "(no output)" : run.output.slice(-limit);
      return `${fenced(run.command, "sh")}\n\nExit code ${run.exitCode}:\n\n` +
        fenced(output);
    })
    .join("\n\n");
}

/** What the send-back comment tells the Writer about a failed recheck. */
export function failureText(
  base: string,
  head: string,
  failed: Extract<Combined, { outcome: "fail" }>,
): string {
  const { rebased, baseRuns } = failed;
  const failures = [...rebased, ...baseRuns].filter((run) => run.exitCode !== 0);
  const limit = Math.floor(commentOutputLimit / failures.length);
  const onBase = failureList(baseRuns, limit);
  return [
    `The repository's \`checks\` fail on ${head} rebased onto \`${base}\` ` +
      `(${failed.base}), so it was not merged.`,
    "Failing on the rebased head:",
    failureList(rebased, limit),
    onBase === ""
      ? `Every check passes on ${failed.base} alone.`
      : `Failing on ${failed.base} alone:\n\n${onBase}`,
    rebaseInstructions(base),
  ].join("\n\n");
}
