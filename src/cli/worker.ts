// What `nibfin run` and `nibfin route` do for the job nibfin-host started Core for in a
// job container (src/host/README.md): connect as the
// Nibfin App bot with the job's renewing installation token, send every wake to the
// Worker, check the job's writers, and ask for consent when the job starts.
import { type ClientOptions, connectBot } from "../github/client.ts";
import {
  type ActingClient,
  type IssueRef,
  readIssueRecord,
  readRepoOwnerId,
  type Repo,
} from "../github/index.ts";
import { isWriteSource } from "../github/pull-request.ts";
import { askForConsent, type WorkerScope } from "../route/index.ts";
import { StageError } from "../stages/index.ts";
import type { HostPost } from "../stages/host-socket.ts";
import { seenCommitOf, type WorkerRoute } from "../stages/job-route.ts";
import { openJobToken, type TokenSource } from "../stages/job-token.ts";

/** A Worker-route client and the token source it and Git use. */
export interface JobConnection {
  client: ActingClient;
  tokens: TokenSource;
}

/** How a Worker-route command connects; tests replace it. */
export type ConnectJob = (
  route: WorkerRoute,
  token: string,
  log: (line: string) => void,
) => Promise<JobConnection>;

/**
 * Connects as the Nibfin App bot: asks the job socket for the job's token (`POST
 * /token`), whose answer names the bot (Proposal R4.60); it must be
 * `NIBFIN_GITHUB_BOT`. The client renews the token through the socket when due, and
 * carries the job's commit signal for CD. `post` and `options` replace the socket
 * call and the client options in tests.
 */
export const connectJobWith = (
  post?: HostPost,
  options: ClientOptions = {},
): ConnectJob => async (route, token, log) => {
  const { tokens, bot } = await openJobToken(
    route.socket,
    token,
    post === undefined ? {} : { post },
  );
  if (bot.login.toLowerCase() !== route.bot.toLowerCase()) {
    throw new StageError(
      "STAGE_INPUT_INVALID",
      "NIBFIN_GITHUB_BOT differs from the bot the job's token answer names",
    );
  }
  const seenCommit = seenCommitOf(route);
  const identity = seenCommit === undefined ? { bot } : { bot, seenCommit };
  const client = await connectBot(tokens, identity, options, log);
  return { client, tokens };
};

/** `connectJobWith` on the real job socket and GitHub. */
export const connectJob: ConnectJob = connectJobWith();

/** The dispatch scope of a Worker-route job. */
export function workerScope(
  route: WorkerRoute,
  client: ActingClient,
  log: (line: string) => void,
  post?: HostPost,
): WorkerScope {
  return {
    kind: "worker",
    client,
    socket: route.socket,
    job: route.job,
    log,
    ...(post === undefined ? {} : { post }),
  };
}

/**
 * Whether the job may route (Proposal R3.56): a commit or check wake is
 * `unconditional`; otherwise one of the event senders in `writers` must be a write
 * source (an App bot, or a login with admin or write permission).
 */
export async function hasWriteSource(
  route: WorkerRoute,
  client: ActingClient,
  repo: Repo,
): Promise<boolean> {
  if (route.job.unconditional) {
    return true;
  }
  for (const writer of route.job.writers) {
    if (await isWriteSource(client, repo, writer)) {
      return true;
    }
  }
  return false;
}

/**
 * The consent step under the Worker route (Proposal R4.26), when the Issue's job
 * starts on its first Assignee's host: a first Assignee who does not own the Issue's
 * repository, was assigned by someone else and was not asked yet gets `pause` and one
 * consent comment, and the job stops (returns true). An Issue split from a `request`
 * assigned to them does not count as assigned by someone else. Other Assignees are
 * never asked.
 */
export async function askWorkerConsent(
  scope: WorkerScope,
  issue: IssueRef,
): Promise<boolean> {
  const { assignees } = await readIssueRecord(scope.client, issue);
  const first = assignees.at(0);
  if (first === undefined) {
    return false;
  }
  const owner = await readRepoOwnerId(scope.client, issue);
  return askForConsent(scope, issue, [first], owner);
}
