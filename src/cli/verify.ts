import { dispatchVerify } from "../route/index.ts";
import { postHost, refusalOf } from "../stages/host-socket.ts";
import { readRepo, required, StageError } from "../stages/index.ts";
import { checkJobSubject, readJobRoute } from "../stages/job-route.ts";
import { runVerification } from "../verify/run.ts";
import { type CliIo, printFailure } from "./failure.ts";
import { reportCause } from "./report-cause.ts";
import { lineLog, type WorkerDeps } from "./route.ts";
import { connectJob, workerScope } from "./worker.ts";

/**
 * The `nibfin verify --repo <owner>/<repo>` options and environment, which must name a
 * verify job of that repository.
 */
function readVerifyInput(args: readonly string[], env: NodeJS.ProcessEnv) {
  const [flag, value] = args;
  if (args.length !== 2 || flag !== "--repo") {
    throw new StageError("STAGE_INPUT_INVALID", "only --repo <owner>/<repo> is taken");
  }
  const route = readJobRoute(env);
  const repo = readRepo(value, "--repo");
  const token = required(env.NIBFIN_GITHUB_TOKEN, "NIBFIN_GITHUB_TOKEN");
  checkJobSubject(route, { repo, stage: "verify" });
  return { repo, token, route };
}

/**
 * `nibfin verify`: one pass of the repository's verification line, as the App bot. A
 * round belongs to no Issue, so a failure of the job itself is only its exit code, its
 * cause code for nibfin-host and its log.
 */
export async function runVerify(
  args: readonly string[],
  io: CliIo,
  env: NodeJS.ProcessEnv,
  worker: WorkerDeps = {},
): Promise<number> {
  const connect = worker.connectJob ?? connectJob;
  const log = lineLog(io);
  try {
    const { repo, token, route } = readVerifyInput(args, env);
    const { client } = await connect(route, token, log);
    const scope = workerScope(route, client, log, worker.post);
    await runVerification(
      client,
      repo,
      (stage) => dispatchVerify(scope, repo, stage),
      log,
      {
        reason: route.job.reason,
        requestLimit: async (minutes) => {
          const post = worker.post ?? postHost;
          const answer = await post(route.socket, "/limit", { minutes });
          if (answer.status !== 200) {
            throw refusalOf("/limit", answer);
          }
        },
      },
    );
    return 0;
  } catch (error) {
    printFailure(io, error);
    await reportCause(io, env, error);
    return 1;
  }
}
