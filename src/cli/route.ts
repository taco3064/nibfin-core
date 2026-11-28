import {
  type ActingClient,
  freshReads,
  newestMergeOf,
  type Repo,
} from "../github/index.ts";
import {
  cdWaiters,
  checkEndedRun,
  continueAfterStage,
  deleteIssueBranches,
  dispatchRoute,
  type DispatchScope,
  dispatchStage,
  readRoute,
  repairDispatcher,
  rerouteIssue,
  routeEvent,
  type RouteTarget,
  stopUndelivered,
  wakeBlocked,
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
  runUrl,
  StageError,
  systemClock,
} from "../stages/index.ts";
import { askPerson, type CliIo, printFailure } from "./failure.ts";

/**
 * How the CLI connects to GitHub: a client that writes as the token's account and
 * writes its rate-limit waits to `log` (the Job log).
 */
export type Connect = (
  token: string,
  log: (line: string) => void,
) => Promise<ActingClient>;

interface RouteInput {
  repo: Repo;
  target: RouteTarget;
  token: string;
  runRepo: Repo;
  runId: number | undefined;
}

const routeFlags = ["--repo", "--issue", "--sha", "--branch", "--ended-run"];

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

function readTarget(options: Map<string, string>): RouteTarget {
  const given = ["--issue", "--sha", "--branch"].filter((flag) => options.has(flag));
  if (given.length !== 1) {
    throw invalid("exactly one of --issue, --sha and --branch is needed");
  }
  const value = options.get(given[0])!;
  const endedRun = options.get("--ended-run");
  if (given[0] === "--issue") {
    const issue = positiveInteger(value, "--issue");
    return endedRun === undefined
      ? { issue }
      : { issue, endedRun: positiveInteger(endedRun, "--ended-run") };
  }
  if (endedRun !== undefined) {
    throw invalid("--ended-run needs --issue");
  }
  if (given[0] === "--sha") {
    if (!/^[0-9a-f]{7,64}$/.test(value)) {
      throw invalid("--sha must be a commit SHA");
    }
    return { sha: value };
  }
  return { branch: value };
}

/** The `nibfin route` options and environment; names a bad field, never its value. */
export function readRouteInput(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): RouteInput {
  const options = routeOptions(args);
  return {
    repo: readRepo(options.get("--repo"), "--repo"),
    target: readTarget(options),
    token: required(env.NIBFIN_GITHUB_TOKEN, "NIBFIN_GITHUB_TOKEN"),
    runRepo: readRepo(env.NIBFIN_RUN_REPO, "NIBFIN_RUN_REPO"),
    runId:
      env.NIBFIN_RUN_ID === undefined
        ? undefined
        : positiveInteger(env.NIBFIN_RUN_ID, "NIBFIN_RUN_ID"),
  };
}

/** Writes one line to the Job log (stdout). */
export const lineLog = (io: CliIo) => (line: string) => void io.stdout.write(`${line}\n`);

/**
 * The route of one Issue of an `--issue` target: derives its route, deletes a closed
 * Issue's branches (#700), runs the repair stage for an Issue with `pending` and
 * nothing to route (a failure of the repair stage itself names it, R4.50), reroutes
 * it once the repair removed `pending`, stops it with `pending` when a blocker closed
 * without `delivered` (`stopUndelivered`), dispatches its stage, and for a closed
 * Issue wakes the Issues it blocks when it has nothing to run (`wakeBlocked`) and the
 * red merges that may wait on its newest merge. Any other failure sets
 * `pending` on the Issue. Returns the exit code: 1 after a failure, else 0.
 */
async function routeOneIssue(
  io: CliIo,
  scope: DispatchScope,
  repo: Repo,
  issue: number,
  url: string | undefined,
  clock: RepairClock,
): Promise<number> {
  const { client, log } = scope;
  const ref = { ...repo, number: issue };
  const name = `${repo.owner}/${repo.repo}#${issue}`;
  try {
    const state = await readRoute(client, repo, issue, log);
    if (!state.open) {
      await deleteIssueBranches(client, repo, issue, log);
    }
    if (state.route === null && state.repair !== null) {
      log(`${name}: repair (${state.repair.kind})`);
      let outcome: RepairOutcome;
      try {
        const dispatcher = repairDispatcher(scope, repo, issue, state.assignees);
        outcome = await runRepair(client, ref, state.repair, clock, log, dispatcher);
      } catch (error) {
        // The repair stage failed: R4.5's comment names it, so it does not start
        // again for this stop (Proposal R4.50).
        printFailure(io, error);
        await askPerson(io, client, ref, error, url, "repair");
        return 1;
      }
      if (outcome === "released") {
        freshReads(client);
        await rerouteIssue(scope, repo, issue);
      }
    } else if (state.route === null) {
      log(`${name}: nothing to run (${describeStage(state.stage)})`);
      await stopUndelivered(scope, ref, state, url);
    } else {
      await dispatchStage(scope, repo, issue, state.route);
    }
    if (!state.open && state.route === null) {
      // Closed without a delivery: the Issues it blocks can never clear it, so
      // their own routes stop them with `pending`.
      await wakeBlocked(scope, ref);
    }
    if (!state.open) {
      await wakeAfterClose(scope, repo, issue);
    }
    return 0;
  } catch (error) {
    printFailure(io, error);
    await askPerson(io, client, ref, error, url);
    return 1;
  }
}

/**
 * For `--issue` with `--ended-run`: checks the ended run (`checkEndedRun`) and, when
 * the route run it names held the Issue's repair, runs the Issue's route
 * (`routeOneIssue`) to continue it. A failure of the check sets `pending` on the
 * Issue. Returns the exit code.
 */
async function routeEndedRun(
  io: CliIo,
  scope: DispatchScope,
  repo: Repo,
  issue: number,
  endedRun: number,
  url: string | undefined,
  clock: RepairClock,
): Promise<number> {
  const ref = { ...repo, number: issue };
  try {
    const { client, runRepo, runId, log } = scope;
    const result = await checkEndedRun(client, ref, runRepo, endedRun, runId, log);
    if (result === "done") {
      return 0;
    }
  } catch (error) {
    printFailure(io, error);
    await askPerson(io, scope.client, ref, error, url);
    return 1;
  }
  return routeOneIssue(io, scope, repo, issue, url, clock);
}

/**
 * `nibfin route`: for `--issue`, derives the Issue's route, deletes a closed Issue's
 * branches (#700), then dispatches its stage (deduplicated); for `--sha` or
 * `--branch`, maps the event to its Issues (a commit can belong to several, #771)
 * and dispatches one route run per Issue in turn, so every stage decision happens
 * inside the Issue's own concurrency group. Then, for `--sha` (also a commit of no
 * Issue) and for a closed Issue's newest merge, wakes the Issues whose red merge may
 * wait on that push head (`cdWaiters`, #772). A failure once an Issue is known sets
 * `pending` on that Issue only (for the `--sha` waiter walk, on the commit's first
 * Issue); the other Issues are still dispatched, and the command exits 1 when any
 * failed. For `--issue`, an Issue with `pending` and nothing to route runs the
 * repair stage (#777, `runRepair`); when it removes `pending`, the Issue is routed
 * and dispatched once more; a stop the code cannot decide goes to the repair agent
 * in a `repair` stage Job (#778). A failure of the repair stage itself sets
 * `pending` with the line `- Stage: \`repair\`` (Proposal R4.50). An Issue blocked by
 * an Issue closed without `delivered` gets `pending` (`stopUndelivered`), and an Issue
 * that closed with nothing to run wakes the open Issues it blocks (`wakeBlocked`), so
 * neither waits silently (Proposal R4.6). With `--ended-run <id>` (only with
 * `--issue`), it first checks that ended shared-runner run (`routeEndedRun`): it
 * reports a run nothing reported, and runs the Issue's route only to continue a
 * repair the ended route run held.
 */
export async function runRoute(
  args: readonly string[],
  io: CliIo,
  env: NodeJS.ProcessEnv,
  connect: Connect,
  clock: RepairClock = systemClock,
): Promise<number> {
  let input: RouteInput;
  let client: ActingClient;
  let issues: number[];
  try {
    input = readRouteInput(args, env);
    client = await connect(input.token, lineLog(io));
    issues = await routeEvent(client, input.repo, input.target);
  } catch (error) {
    printFailure(io, error);
    return 1;
  }
  const { repo, target } = input;
  const log = lineLog(io);
  const scope = { client, runRepo: input.runRepo, runId: input.runId, log };
  const name = `${repo.owner}/${repo.repo}`;
  if (issues.length === 0) {
    log(`${name}: ${JSON.stringify(target)} belongs to no Issue; nothing to route`);
  }
  const url = runUrl(input.runRepo, input.runId);
  let code = 0;
  for (const issue of issues) {
    if ("issue" in target) {
      const result =
        target.endedRun === undefined
          ? await routeOneIssue(io, scope, repo, issue, url, clock)
          : await routeEndedRun(io, scope, repo, issue, target.endedRun, url, clock);
      code = Math.max(code, result);
      continue;
    }
    try {
      await dispatchRoute(scope, repo, { issue });
    } catch (error) {
      printFailure(io, error);
      await askPerson(io, client, { ...repo, number: issue }, error, url);
      code = 1;
    }
  }
  if ("sha" in target) {
    try {
      await cdWaiters(scope, repo, target.sha, issues);
    } catch (error) {
      printFailure(io, error);
      const first = issues[0];
      if (first !== undefined) {
        await askPerson(io, client, { ...repo, number: first }, error, url);
      }
      code = 1;
    }
  }
  return code;
}

/**
 * A closed Issue may be the one a newer red merge waits on (#772): its newest merge,
 * when it has one, starts the same waiter walk as a completed CD event.
 */
async function wakeAfterClose(
  scope: DispatchScope,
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
  context: Pick<
    JobContext,
    "repo" | "issue" | "reason" | "runRepo" | "runId" | "nextFile"
  >,
  stage: "scope" | "shape" | "deliver" | "review" | "finish",
): Promise<void> {
  if (context.nextFile === undefined) {
    io.stdout.write("NIBFIN_NEXT_FILE is not set; nothing is dispatched\n");
    return;
  }
  if (context.runRepo === undefined) {
    throw invalid("NIBFIN_RUN_REPO is missing");
  }
  const record = await readNextAction(context.nextFile);
  const scope = {
    client,
    runRepo: context.runRepo,
    runId: context.runId,
    log: lineLog(io),
  };
  const finished = {
    repo: context.repo,
    issue: context.issue,
    stage,
    reason: context.reason ?? null,
  };
  await continueAfterStage(scope, finished, record);
}
