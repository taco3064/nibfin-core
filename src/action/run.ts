// The Action's command: connects its inputs and the Job log to the Core module that
// holds its rules.
import { type ActingClient, connectClient, type LogLine } from "../github/client.ts";
import { dispatchRepository } from "../github/workflow-dispatch.ts";
import { describeFailure } from "../stages/pending.ts";
import { readCommand, readRepositoryDispatchInputs } from "./inputs.ts";

export interface OutputStream {
  write(text: string): unknown;
}

export interface ActionIo {
  stdout: OutputStream;
  stderr: OutputStream;
}

/** What the Action uses; tests replace them. */
export interface ActionDeps {
  env: NodeJS.ProcessEnv;
  connect: (token: string, log: LogLine) => Promise<ActingClient>;
}

export const defaultActionDeps: ActionDeps = {
  env: process.env,
  connect: (token, log) => connectClient(token, {}, log),
};

const lineLog = (io: ActionIo) => (line: string) => void io.stdout.write(`${line}\n`);

/**
 * `repository-dispatch`: sends the `event-type` event with the JSON `payload` to
 * `repository` (`dispatchRepository`), as `nibfin-e2e-notify.yml` asks nibfin-e2e to
 * retest a delivered Issue. The log names the event and the repository, never the
 * payload.
 */
async function repositoryDispatch(io: ActionIo, deps: ActionDeps): Promise<number> {
  const inputs = readRepositoryDispatchInputs(deps.env);
  const client = await deps.connect(inputs.token, lineLog(io));
  const { repository, eventType, payload } = inputs;
  await dispatchRepository(client, repository, eventType, payload);
  io.stdout.write(`Sent ${eventType} to ${repository.owner}/${repository.repo}\n`);
  return 0;
}

/**
 * Runs the command the `command` input names and returns the exit code: 0 when it
 * did its work, 1 with the failure on stderr (its code and message, never an input's
 * value).
 */
export async function runAction(io: ActionIo, deps: ActionDeps): Promise<number> {
  try {
    // `repository-dispatch` is the only command `readCommand` accepts.
    readCommand(deps.env);
    return await repositoryDispatch(io, deps);
  } catch (error) {
    io.stderr.write(`nibfin: ${describeFailure(error)}\n`);
    return 1;
  }
}
