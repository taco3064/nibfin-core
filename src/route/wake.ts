// The wake: turns one GitHub event of a repository into a route run of the
// execution repository's nibfin-shared-runner.yml. Events only wake an Issue; the
// route decides what runs (R4.35). The Action's `wake` command runs it (#776); the
// payload rules themselves live in `wake-target.ts`, shared with the Nibfin Worker.
import type { ActingClient } from "../github/client.ts";
import { isWriteSource } from "../github/pull-request.ts";
import { formatIssue, type Repo } from "../github/repo.ts";
import { readRepo } from "../stages/context.ts";
import { StageError } from "../stages/errors.ts";
import { askPersonOnce, describeFailure } from "../stages/pending.ts";
import { dispatchRoute } from "./dispatch.ts";
import { routeEvent, type RouteTarget } from "./event-issues.ts";
import {
  reviewBranch,
  reviewWriter,
  type WakePayload,
  wakeTargetOf,
} from "./wake-target.ts";

export type { WakePayload } from "./wake-target.ts";

/**
 * What an event asks for: nothing (`skip`, with the log line saying why), or a route
 * run of `target` dispatched to `executionRepo`, after `writer` (when set) is found
 * to have admin or write permission.
 */
export type WakeDecision =
  | { kind: "skip"; reason: string }
  | {
      kind: "wake";
      executionRepo: Repo;
      target: RouteTarget;
      writer: string | undefined;
    };

/** The execution repository, required before any target or token is used. */
function executionRepoOf(value: string | undefined): Repo {
  if (value === undefined || value.trim() === "") {
    throw new StageError(
      "STAGE_INPUT_INVALID",
      "The variable NIBFIN_EXECUTION_REPO is not set (input execution-repo)",
    );
  }
  return readRepo(value, "NIBFIN_EXECUTION_REPO");
}

/**
 * What an event of `repo` wakes, decided from its payload alone (`wakeTargetOf`),
 * before any token is used, with the workflows' rules in their order: every event
 * but `pull_request_review` first needs the execution repository; a review needs it
 * after its branch filter (`reviewBranch`) and before its sender (`reviewWriter`).
 *
 * A missing or invalid `NIBFIN_EXECUTION_REPO`, or a payload without a field its event
 * always has, is `STAGE_INPUT_INVALID`.
 */
export function wakeOf(
  eventName: string,
  payload: WakePayload,
  repo: Repo,
  executionRepo: string | undefined,
): WakeDecision {
  if (eventName === "pull_request_review") {
    const found = reviewBranch(payload, `${repo.owner}/${repo.repo}`);
    if ("skip" in found) {
      return { kind: "skip", reason: found.skip };
    }
    const execution = executionRepoOf(executionRepo);
    const writer = reviewWriter(payload);
    return { kind: "wake", executionRepo: execution, target: found, writer };
  }
  const execution = executionRepoOf(executionRepo);
  const decided = wakeTargetOf(eventName, payload, repo);
  return decided.kind === "skip" ? decided : { ...decided, executionRepo: execution };
}

/** What `runWake` reads: the event, its repository and this run's URL. */
export interface WakeInput {
  eventName: string;
  payload: WakePayload;
  repo: Repo;
  /** The `NIBFIN_EXECUTION_REPO` variable as the workflow passed it. */
  executionRepo: string | undefined;
  url: string | undefined;
}

/**
 * After a failed wake, asks a person once on each Issue of the target (`routeEvent`)
 * with the failure itself (`askPersonOnce`): an Issue whose `pending` stands is left
 * as it is. Nothing is written when the target belongs to no Issue or its Issues
 * cannot be read.
 */
async function askPeople(
  client: ActingClient,
  input: WakeInput,
  target: RouteTarget,
  error: unknown,
  log: (line: string) => void,
): Promise<void> {
  let issues: number[];
  try {
    issues = await routeEvent(client, input.repo, target);
  } catch (readError) {
    const reason = describeFailure(readError);
    log(`The wake failed and its Issues could not be read (${reason}); no pending added`);
    return;
  }
  if (issues.length === 0) {
    log("The wake failed and belongs to no Issue; no pending added");
  }
  for (const number of issues) {
    const issue = { ...input.repo, number };
    const name = formatIssue(issue);
    try {
      const wrote = await askPersonOnce(client, issue, error, input.url);
      log(
        wrote
          ? `Added pending to ${name}`
          : `${name}: Nibfin's stop stands; left as it is`,
      );
    } catch (writeError) {
      log(`Could not add pending to ${name}: ${describeFailure(writeError)}`);
    }
  }
}

/**
 * Wakes the event's Issue (`wakeOf`): a skipped event logs why and never connects.
 * Otherwise it connects, checks the writer's permission (`isWriteSource`: an App bot,
 * or a login with admin or write permission; without it nothing is routed) and
 * dispatches the route run (`dispatchRoute`). When that fails, each Issue of the
 * target is asked about once (`askPersonOnce`) and the failure is thrown on, so the
 * run fails.
 */
export async function runWake(
  input: WakeInput,
  connect: () => Promise<ActingClient>,
  log: (line: string) => void,
): Promise<void> {
  const decision = wakeOf(
    input.eventName,
    input.payload,
    input.repo,
    input.executionRepo,
  );
  if (decision.kind === "skip") {
    log(decision.reason);
    return;
  }
  const client = await connect();
  const { target, writer } = decision;
  try {
    if (writer !== undefined && !(await isWriteSource(client, input.repo, writer))) {
      log(`${writer} has no admin or write permission; not routed`);
      return;
    }
    const scope = { client, runRepo: decision.executionRepo, runId: undefined, log };
    await dispatchRoute(scope, input.repo, target);
  } catch (error) {
    await askPeople(client, input, target, error, log);
    throw error;
  }
}
