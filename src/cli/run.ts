import { type ActingClient, connectClient } from "../github/index.ts";
import { rerouteIssue } from "../route/index.ts";
import {
  defaultStageDeps,
  type FinishContext,
  isWait,
  type JobContext,
  readFinishContext,
  readJobContext,
  type RepairClock,
  runDeliverStage,
  runRepairStage,
  runFinishStage,
  runReviewStage,
  runScopeStage,
  runShapeStage,
  runUrl,
  StageError,
} from "../stages/index.ts";
import { runHost } from "../host/cli.ts";
import { askPerson, type CliIo, printFailure } from "./failure.ts";
import { renderWorkflowsCommand } from "./render-workflows.ts";
import { type Connect, lineLog, routeAfterStage, runRoute } from "./route.ts";
import { readVersion } from "./version.ts";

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
       nibfin route --repo <owner>/<repo> (--issue <n> | --sha <sha> | --branch <b>)
       nibfin host run
       nibfin host status [--follow]
       nibfin host log <job id>
       nibfin render-workflows --set execution|peer --channel own|user [--image <ref>]
                  [--commit <sha>] --default-branch <branch> [--workflow <name>]...

Options:
  --help     Show this help
  --version  Print the nibfin version

The run and route commands read the rest of their context from the environment;
see src/stages/README.md and src/route/README.md. render-workflows prints the
rendered workflow files as JSON; see src/workflows/README.md. host runs
nibfin-host on a user host; see src/host/README.md.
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

/** What `nibfin run` and `nibfin route` use; tests replace them. */
export interface RunDeps {
  env: NodeJS.ProcessEnv;
  connect: Connect;
  stages: Readonly<StageRunners>;
  /** The repair stage's clock (`nibfin route`); the system clock by default. */
  clock?: RepairClock;
}

export const defaultRunDeps: RunDeps = {
  env: process.env,
  connect: (token, log) => connectClient(token, {}, log),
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
 * once from the execution repository (#778).
 */
export async function rerouteAfterRepair(
  context: JobContext,
  client: ActingClient,
): Promise<void> {
  const { runRepo } = context;
  if (runRepo === undefined) {
    throw new StageError("STAGE_INPUT_INVALID", "NIBFIN_RUN_REPO is missing");
  }
  const log = (line: string) => void process.stdout.write(`${line}\n`);
  const scope = { client, runRepo, runId: context.runId, log };
  await rerouteIssue(scope, context.repo, context.issue);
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
 * exists sets `pending` on the Issue and exits 1, except `STAGE_WRITER_ACTIVE`: a
 * wait that writes nothing and exits 0, so a non-zero exit always means a person must
 * act. A failure of the repair stage names it on the `pending` comment, so it does
 * not start again for that stop (Proposal R4.50).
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
      const finish = readFinishContext(args, deps.env);
      context = finish;
      runner = (acting) => deps.stages.finish(finish, acting);
    } else {
      const job = readJobContext(args, deps.env);
      context = job;
      runner = (acting) => deps.stages[stage](job, acting);
    }
    client = await deps.connect(context.token, lineLog(io));
  } catch (error) {
    printFailure(io, error);
    return 1;
  }
  try {
    const code = await runner(client);
    if (code === 0 && stage !== "repair") {
      await routeAfterStage(io, client, context, stage);
    }
    return code;
  } catch (error) {
    printFailure(io, error);
    if (isWait(error)) {
      return 0;
    }
    const issue = { ...context.repo, number: context.issue };
    const url = runUrl(context.runRepo, context.runId);
    await askPerson(
      io,
      client,
      issue,
      error,
      url,
      stage === "repair" ? "repair" : undefined,
    );
    return 1;
  }
}

export async function run(
  args: readonly string[],
  io: CliIo,
  deps: RunDeps = defaultRunDeps,
): Promise<number> {
  if (args[0] === "run") {
    return runStage(args.slice(1), io, deps);
  }
  if (args[0] === "route") {
    return runRoute(args.slice(1), io, deps.env, deps.connect, deps.clock);
  }
  if (args[0] === "host") {
    return runHost(args.slice(1), io);
  }
  if (args[0] === "render-workflows") {
    return renderWorkflowsCommand(args.slice(1), io);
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
