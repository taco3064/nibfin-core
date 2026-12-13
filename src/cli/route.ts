import { readDeliveryAt } from "../config/delivery.ts";
import {
  type ActingClient,
  freshReads,
  guardIssue,
  type IssueRef,
  newestMergeOf,
  readBranchHead,
  readDefaultBranch,
  type Repo,
} from "../github/index.ts";
import {
  cdWaiters,
  continueAfterStage,
  deleteIssueBranches,
  dispatchRoute,
  dispatchStage,
  dispatchVerify,
  readRoute,
  repairDispatcher,
  rerouteIssue,
  routeEvent,
  type RouteTarget,
  stopUndelivered,
  wakeBlocked,
  type WorkerScope,
} from "../route/index.ts";
import {
  describeStage,
  type JobContext,
  positiveInteger,
  readNextAction,
  readRepo,
  type RepairClock,
  type RepairOutcome,
  required,
  runRepair,
  StageError,
  systemClock,
} from "../stages/index.ts";
import { readOomKills } from "../stages/host-memory.ts";
import type { HostPost } from "../stages/host-socket.ts";
import {
  checkJobSubject,
  commitReason,
  readJobRoute,
  runReference,
  type WorkerRoute,
} from "../stages/job-route.ts";
import { verificationLine } from "../verify/line.ts";
import {
  askPerson,
  type CliIo,
  memoryCause,
  printFailure,
  type ReadOomKills,
} from "./failure.ts";
import { reportCause } from "./report-cause.ts";
import {
  type ConnectJob,
  connectJob,
  hasWriteSource,
  workerScope,
} from "./worker.ts";

/** An event target `nibfin route` takes: an Issue, or a commit to map to Issues. */
type CommandTarget = Exclude<RouteTarget, { branch: string }>;

/** The input of `nibfin route`. */
interface RouteInput {
  repo: Repo;
  target: CommandTarget;
  token: string;
  route: WorkerRoute;
}

const routeFlags = ["--repo", "--issue", "--sha"];

function invalid(message: string): StageError {
  return new StageError("STAGE_INPUT_INVALID", message);
}

/** `--<name> <value>` pairs of `nibfin route`. */
function routeOptions(args: readonly string[]): Map<string, string> {
  const options = new Map<string, string>();
  for (let index = 0; index < args.length; index += 2) {
    const flag = args[index];
    const value = args[index + 1];
    if (!routeFlags.includes(flag)) {
      throw invalid(`${JSON.stringify(flag)} is not a known option`);
    }
    if (value === undefined || value.startsWith("--")) {
      throw invalid(`${flag} needs a value`);
    }
    if (options.has(flag)) {
      throw invalid(`${flag} is given more than once`);
    }
    options.set(flag, value);
  }
  return options;
}

function readTarget(options: Map<string, string>): CommandTarget {
  const given = ["--issue", "--sha"].filter((flag) => options.has(flag));
  if (given.length !== 1) {
    throw invalid("exactly one of --issue and --sha is needed");
  }
  const value = options.get(given[0])!;
  if (given[0] === "--issue") {
    return { issue: positiveInteger(value, "--issue") };
  }
  if (!/^[0-9a-f]{7,64}$/.test(value)) {
    throw invalid("--sha must be a commit SHA");
  }
  return { sha: value };
}

/**
 * The `nibfin route` options and environment; names a bad field, never its value. The
 * command must name the job's repository and Issue or commit.
 */
export function readRouteInput(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): RouteInput {
  const options = routeOptions(args);
  const route = readJobRoute(env);
  const input = {
    repo: readRepo(options.get("--repo"), "--repo"),
    target: readTarget(options),
    token: required(env.NIBFIN_GITHUB_TOKEN, "NIBFIN_GITHUB_TOKEN"),
  };
  checkJobSubject(route, { repo: input.repo, stage: "route", ...input.target });
  return { ...input, route };
}

/** How a job reaches GitHub and the Worker and reads its OOM kills; for tests. */
export interface WorkerDeps {
  connectJob?: ConnectJob;
  post?: HostPost;
  oomKills?: ReadOomKills;
}

/** Writes one line to the Job log (stdout). */
export const lineLog = (io: CliIo) => (line: string) => void io.stdout.write(`${line}\n`);

/**
 * `nibfin route`: for `--issue`, derives the Issue's route, deletes a closed Issue's
 * branches (#700), then dispatches its stage; for `--sha`, maps the commit to its
 * Issues (it can belong to several, #771) and wakes one route job per Issue in turn,
 * so every stage decision happens in the Issue's own job, which the Worker serializes.
 * Then, for `--sha` (also a commit of no
 * Issue) and for a closed Issue's newest merge, wakes the Issues whose red merge may
 * wait on that push head (`cdWaiters`, #772). A failure once an Issue is known sets
 * `pending` on that Issue only (for the `--sha` waiter walk, on the commit's first
 * Issue); the other Issues are still dispatched, and the command exits 1 when any
 * failed. A `--issue` job whose writer check fails after connecting sets `pending`
 * too, with that cause. For `--issue`, an Issue with `pending` and nothing to route
 * runs the repair stage (#777, `runRepair`); when it removes `pending`, the Issue is
 * routed and dispatched once more; a stop the code cannot decide goes to the repair agent
 * in a `repair` stage Job (#778). A failure of the repair stage itself sets
 * `pending` with the line `- Stage: \`repair\`` (Proposal R4.50). An Issue blocked by
 * an Issue closed without `delivered` gets `pending` (`stopUndelivered`), and an Issue
 * that closed with nothing to run wakes the open Issues it blocks (`wakeBlocked`): one
 * closed without delivery, so they do not wait silently (Proposal R4.6), or one
 * delivered by hand that has no stage to run (neither `scope` nor `request`, or no
 * Assignee), so they can start (Proposal R4.29). Under after-merge verification `--sha`
 * maps to no Issue (Proposal R3.31): it only wakes the repository's verification job
 * when the commit is the default branch head and a line is declared (R3.61). An Issue
 * closed during a `--issue` job gets no further write (`guardIssue`, Proposal R4.64);
 * a failed job leaves its first cause code for nibfin-host (`reportCause`).
 */
export async function runRoute(
  args: readonly string[],
  io: CliIo,
  env: NodeJS.ProcessEnv,
  clock: RepairClock = systemClock,
  worker: WorkerDeps = {},
): Promise<number> {
  const connect = worker.connectJob ?? connectJob;
  const cause = (error: unknown) =>
    memoryCause(error, worker.oomKills ?? readOomKills);
  let input: RouteInput;
  let client: ActingClient;
  let issues: number[];
  const log = lineLog(io);
  try {
    input = readRouteInput(args, env);
    client = (await connect(input.route, input.token, log)).client;
  } catch (error) {
    printFailure(io, error);
    await reportCause(io, env, error);
    return 1;
  }
  const { repo, target, route } = input;
  try {
    if (!(await hasWriteSource(route, client, repo))) {
      log("No writer of this job has write access; not routed");
      return 0;
    }
    if ("issue" in target) {
      client = await guardIssue(client, { ...repo, number: target.issue });
    }
    if ("sha" in target) {
      // The merge itself delivers, so no push or workflow run continues any Issue.
      const branch = await readDefaultBranch(client, repo);
      const delivery = await readDeliveryAt(client, repo, branch);
      if (delivery.mode === "verify-after-merge") {
        const name = `${repo.owner}/${repo.repo}@${target.sha}`;
        // The head check keeps out statuses and runs on pull request heads.
        if ("steps" in verificationLine(delivery) &&
          (await readBranchHead(client, repo, branch)) === target.sha) {
          await dispatchVerify(workerScope(route, client, log, worker.post), repo);
        } else {
          log(`${name}: commits wake nothing under after-merge verification`);
        }
        return 0;
      }
    }
    issues = await routeEvent(client, repo, target);
  } catch (error) {
    printFailure(io, error);
    let reported = error;
    // A `--sha` job names no Issue yet, so there is nowhere to ask a person.
    if ("issue" in target) {
      const ref = { ...repo, number: target.issue };
      const url = runReference(input);
      reported = await askPerson(io, client, ref, await cause(error), url);
    }
    await reportCause(io, env, reported);
    return 1;
  }
  const scope = workerScope(route, client, log, worker.post);
  const name = `${repo.owner}/${repo.repo}`;
  if (issues.length === 0) {
    log(`${name}: ${JSON.stringify(target)} belongs to no Issue; nothing to route`);
  }
  const url = runReference(input);
  let code = 0;
  let firstFailure: unknown;
  const failed = (reported: unknown) => {
    firstFailure ??= reported;
    code = 1;
  };
  for (const issue of issues) {
    const ref = { ...repo, number: issue };
    try {
      if ("issue" in target) {
        const state = await readRoute(client, repo, issue, log);
        if (!state.open) {
          await deleteIssueBranches(client, repo, issue, log);
        }
        if (state.route === null && state.repair !== null) {
          log(`${name}#${issue}: repair (${state.repair.kind})`);
          let outcome: RepairOutcome;
          try {
            const { assignees, title } = state;
            const dispatcher = repairDispatcher(scope, repo, issue, assignees, title);
            outcome = await runRepair(client, ref, state.repair, clock, log, dispatcher);
          } catch (error) {
            // The repair stage failed: R4.5's comment names it, so it does not start
            // again for this stop (Proposal R4.50).
            printFailure(io, error);
            const reported = await cause(error);
            failed(await askPerson(io, client, ref, reported, url, "repair"));
            continue;
          }
          if (outcome === "released") {
            freshReads(client);
            await rerouteIssue(scope, repo, issue);
          }
        } else if (state.route === null) {
          log(`${name}#${issue}: nothing to run (${describeStage(state.stage)})`);
          await stopUndelivered(scope, ref, state, url);
        } else {
          await dispatchStage(scope, repo, issue, state.route, state.title);
        }
        if (!state.open && state.route === null) {
          // No stage runs for this closed Issue, so wake the Issues it blocks and let
          // each route decide: closed without `delivered`, it can never clear them and
          // they stop with `pending`; delivered by hand, it no longer blocks them.
          await wakeBlocked(scope, ref);
        }
        if (!state.open) {
          await wakeAfterClose(scope, repo, issue);
        }
      } else {
        const reason = await commitSignal(scope, target.sha, ref);
        await dispatchRoute(scope, repo, { issue }, reason);
      }
    } catch (error) {
      printFailure(io, error);
      failed(await askPerson(io, client, ref, await cause(error), url));
    }
  }
  if ("sha" in target) {
    try {
      await cdWaiters(scope, repo, target.sha, issues);
    } catch (error) {
      printFailure(io, error);
      const first = issues[0];
      let reported = error;
      if (first !== undefined) {
        const ref = { ...repo, number: first };
        reported = await askPerson(io, client, ref, await cause(error), url);
      }
      failed(reported);
    }
  }
  if (code !== 0) {
    await reportCause(io, env, firstFailure);
  }
  return code;
}

/**
 * The reason the wake of commit `sha` gives the route of Issue `ref`: `commit:<sha>`
 * when that commit is the Issue's newest merge, so its route and finish know that
 * merge's push runs are known (Proposal R3.35; see `CdSource`). None otherwise.
 */
async function commitSignal(
  scope: WorkerScope,
  sha: string,
  ref: IssueRef,
): Promise<string | undefined> {
  const { merge } = await newestMergeOf(scope.client, ref, ref.number);
  return merge?.sha === sha ? commitReason(sha) : undefined;
}

/**
 * A closed Issue may be the one a newer red merge waits on (#772): its newest merge,
 * when it has one, starts the same waiter walk as a completed CD event.
 */
async function wakeAfterClose(
  scope: WorkerScope,
  repo: Repo,
  issue: number,
): Promise<void> {
  const { merge } = await newestMergeOf(scope.client, repo, issue);
  if (merge === null) {
    return;
  }
  await cdWaiters(scope, repo, merge.sha, [issue]);
}

/**
 * After `nibfin run` exited 0: reads the next-action file and continues the Issue
 * (wakes, then its deduplicated route, or `pending` on no progress). Without
 * `NIBFIN_NEXT_FILE` nothing is dispatched.
 */
export async function routeAfterStage(
  io: CliIo,
  client: ActingClient,
  context: Pick<JobContext, "repo" | "issue" | "reason" | "nextFile" | "route">,
  stage: "scope" | "shape" | "deliver" | "review" | "finish",
  post?: HostPost,
): Promise<void> {
  if (context.nextFile === undefined) {
    io.stdout.write("NIBFIN_NEXT_FILE is not set; nothing is dispatched\n");
    return;
  }
  const scope = workerScope(context.route, client, lineLog(io), post);
  const record = await readNextAction(context.nextFile);
  const finished = {
    repo: context.repo,
    issue: context.issue,
    stage,
    reason: context.reason ?? null,
  };
  await continueAfterStage(scope, finished, record);
}
