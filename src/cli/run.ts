import { type ActingClient, guardIssue } from "../github/index.ts";
import { rerouteIssue } from "../route/index.ts";
import {
  type ContextInput,
  defaultStageDeps,
  type FinishContext,
  type JobContext,
  readFinishContext,
  PersonAskedError,
  readJobContext,
  type RepairClock,
  runDeliverStage,
  runRepairStage,
  runFinishStage,
  runReviewStage,
  runScopeStage,
  runShapeStage,
} from "../stages/index.ts";
import type { HostPost } from "../stages/host-socket.ts";
import {
  attachJobRoute,
  runReference,
  type WorkerRoute,
} from "../stages/job-route.ts";
import { runHost } from "../host/cli.ts";
import { readOomKills } from "../stages/host-memory.ts";
import {
  askPerson,
  type CliIo,
  memoryAwareExit,
  memoryCause,
  printFailure,
  type ReadOomKills,
} from "./failure.ts";
import { reportCause } from "./report-cause.ts";
import { runImageCheck } from "./image-check.ts";
import { lineLog, routeAfterStage, runRoute } from "./route.ts";
import { runVerify } from "./verify.ts";
import { runVerifyRun } from "./verify-run.ts";
import { readVersion } from "./version.ts";
import {
  askWorkerConsent,
  type ConnectJob,
  connectJob,
  workerScope,
} from "./worker.ts";

export type { CliIo } from "./failure.ts";

export const usage = `Usage: nibfin <option>
       nibfin run --stage scope --repo <owner>/<repo> --issue <n> --provider <p>
                  [--model <model>]
       nibfin run --stage shape --repo <owner>/<repo> --issue <n> --provider <p>
                  [--model <model>]
       nibfin run --stage deliver --repo <owner>/<repo> --issue <n> --provider <p>
                  [--model <model>] [--reason ci-failure|review|cd-failure|conflict]
       nibfin run --stage review --repo <owner>/<repo> --issue <n> --provider <p>
                  [--model <model>]
       nibfin run --stage repair --repo <owner>/<repo> --issue <n> --provider <p>
                  [--model <model>]
       nibfin run --stage finish --repo <owner>/<repo> --issue <n>
       nibfin route --repo <owner>/<repo> (--issue <n> | --sha <sha>)
       nibfin verify --repo <owner>/<repo>
       nibfin verify-run --stage <test|e2e>
       nibfin host run
       nibfin host status [--follow]
       nibfin host log <job id>

Options:
  --help     Show this help
  --version  Print the nibfin version

The run, route and verify commands read the rest of their context from the
environment; see src/stages/README.md, src/route/README.md and
src/verify/README.md. verify-run runs a verification stage's command in its job
container. host runs nibfin-host on a user host; see src/host/README.md.
`;

type StageName = "scope" | "shape" | "deliver" | "review" | "repair" | "finish";
type StageRunner = (context: JobContext, client: ActingClient) => Promise<number>;
/** The finish stage runs no agent, so its context has no agent fields (#755). */
type FinishRunner = (context: FinishContext, client: ActingClient) => Promise<number>;
interface StageRunners {
  scope: StageRunner;
  shape: StageRunner;
  deliver: StageRunner;
  review: StageRunner;
  repair: StageRunner;
  finish: FinishRunner;
}

/** What `nibfin run`, `route` and `verify` use; tests replace them. */
export interface RunDeps {
  env: NodeJS.ProcessEnv;
  stages: Readonly<StageRunners>;
  /** The repair stage's clock (`nibfin route`); the system clock by default. */
  clock?: RepairClock;
  /** How the job connects; `connectJob` by default. */
  connectJob?: ConnectJob;
  /** The job socket call; `postHost` by default. */
  post?: HostPost;
  /** The container's OOM kills; `readOomKills` by default. */
  oomKills?: ReadOomKills;
}

export const defaultRunDeps: RunDeps = {
  env: process.env,
  stages: {
    scope: runScopeStage,
    shape: runShapeStage,
    deliver: (context, client) => runDeliverStage(context, client),
    review: (context, client) => runReviewStage(context, client),
    repair: (context, client) =>
      runRepairStage(context, client, {
        ...defaultStageDeps,
        reroute: rerouteAfterRepair,
      }),
    finish: (context, client) => runFinishStage(context, client),
  },
};

/**
 * After the repair Job removed `pending`: reads the Issue's route and dispatches it
 * once through the Worker.
 */
export async function rerouteAfterRepair(
  context: JobContext,
  client: ActingClient,
): Promise<void> {
  const log = (line: string) => void process.stdout.write(`${line}\n`);
  const scope = workerScope(context.route, client, log);
  await rerouteIssue(scope, context.repo, context.issue);
}

/**
 * Connects as the App bot with the job's renewing token and returns the client and the
 * completed context, whose token source Git and redaction use too.
 */
async function connectStage<T extends ContextInput<FinishContext>>(
  context: T & { route: WorkerRoute },
  io: CliIo,
  deps: RunDeps,
) {
  const connect = deps.connectJob ?? connectJob;
  const { client, tokens } = await connect(context.route, context.token, lineLog(io));
  return { client, context: Object.assign(context, { tokens }) };
}

function stageName(args: readonly string[], deps: RunDeps): StageName | undefined {
  const index = args.indexOf("--stage");
  const stage = index === -1 ? undefined : args[index + 1];
  return stage !== undefined && Object.hasOwn(deps.stages, stage)
    ? (stage as StageName)
    : undefined;
}

/**
 * Runs one stage, then continues the Issue from GitHub state (`routeAfterStage`;
 * the repair stage continues the Issue itself, #778). Any failure once the client
 * exists sets `pending` on the Issue and exits 1, so a non-zero exit means a person
 * must act, unless the Issue was closed during the Job: then nothing more is written
 * to it (`guardIssue`, Proposal R4.64). A failure of the repair stage names it on the
 * `pending` comment, so it does not start again for that stop (Proposal R4.50). A
 * failed run leaves its cause code for nibfin-host (`reportCause`).
 */
async function runStage(
  args: readonly string[],
  io: CliIo,
  deps: RunDeps,
): Promise<number> {
  const stage = stageName(args, deps);
  if (stage === undefined) {
    io.stderr.write(usage);
    return 1;
  }
  let context: FinishContext;
  let runner: (client: ActingClient) => Promise<number>;
  let client: ActingClient;
  try {
    if (stage === "finish") {
      const input = attachJobRoute(readFinishContext(args, deps.env), deps.env, stage);
      const connected = await connectStage(input, io, deps);
      ({ client, context } = connected);
      runner = (acting) => deps.stages.finish(connected.context, acting);
    } else {
      const input = attachJobRoute(readJobContext(args, deps.env), deps.env, stage);
      const connected = await connectStage(input, io, deps);
      ({ client, context } = connected);
      runner = (acting) => deps.stages[stage](connected.context, acting);
    }
  } catch (error) {
    printFailure(io, error);
    await reportCause(io, deps.env, error);
    return 1;
  }
  const issue = { ...context.repo, number: context.issue };
  try {
    client = await guardIssue(client, issue, { ownIssueOnly: stage === "scope" });
    const scope = workerScope(context.route, client, lineLog(io), deps.post);
    if (await askWorkerConsent(scope, { ...context.repo, number: context.issue })) {
      return 0;
    }
    const code = await runner(client);
    if (code === 0 && stage !== "repair") {
      await routeAfterStage(io, client, context, stage, deps.post);
    }
    return code;
  } catch (error) {
    // The stage that asked a person itself has already logged the failure.
    let cause = error instanceof PersonAskedError ? error.original : undefined;
    if (!(error instanceof PersonAskedError)) {
      printFailure(io, error);
      cause = await askPerson(
        io,
        client,
        issue,
        await memoryCause(error, deps.oomKills ?? readOomKills),
        runReference(context),
        stage === "repair" ? "repair" : undefined,
      );
    }
    await reportCause(io, deps.env, cause);
    return 1;
  }
}

/** The commands that run as a job in a container of its own. */
const jobCommands: readonly string[] = ["run", "route", "verify", "verify-run"];

export async function run(
  args: readonly string[],
  io: CliIo,
  deps: RunDeps = defaultRunDeps,
): Promise<number> {
  const code = await runCommand(args, io, deps);
  return jobCommands.includes(args[0])
    ? memoryAwareExit(io, code, deps.oomKills ?? readOomKills)
    : code;
}

async function runCommand(
  args: readonly string[],
  io: CliIo,
  deps: RunDeps,
): Promise<number> {
  if (args[0] === "run") {
    return runStage(args.slice(1), io, deps);
  }
  if (args[0] === "route") {
    return runRoute(args.slice(1), io, deps.env, deps.clock, {
      connectJob: deps.connectJob,
      post: deps.post,
      oomKills: deps.oomKills,
    });
  }
  if (args[0] === "verify") {
    return runVerify(args.slice(1), io, deps.env, {
      connectJob: deps.connectJob,
      post: deps.post,
    });
  }
  if (args[0] === "verify-run") {
    return runVerifyRun(args.slice(1), io, deps.env);
  }
  if (args[0] === "image-check") {
    return runImageCheck(args.slice(1), io);
  }
  if (args[0] === "host") {
    return runHost(args.slice(1), io);
  }
  const option = args.length === 1 ? args[0] : undefined;
  if (option === "--version") {
    io.stdout.write(`${readVersion()}\n`);
    return 0;
  }
  if (option === "--help") {
    io.stdout.write(usage);
    return 0;
  }
  io.stderr.write(usage);
  return 1;
}
