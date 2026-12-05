// The Action's inputs. The runner gives each `with:` input as the environment
// variable `INPUT_<NAME>`, upper cased with hyphens kept. This module only reads and
// checks them.
import type { Repo } from "../github/repo.ts";
import { readRepo, required } from "../stages/context.ts";
import { StageError } from "../stages/errors.ts";

/** The commands of the Action's `command` input. */
export const actionCommands = ["repository-dispatch"] as const;
export type ActionCommand = (typeof actionCommands)[number];

/** The environment variable of the Action input `name`. */
export function inputName(name: string): string {
  return `INPUT_${name.toUpperCase()}`;
}

function input(env: NodeJS.ProcessEnv, name: string): string | undefined {
  return env[inputName(name)];
}

function invalid(field: string, reason: string): StageError {
  return new StageError("STAGE_INPUT_INVALID", `${field} ${reason}`);
}

/** The `command` input; anything else is invalid input, named without its value. */
export function readCommand(env: NodeJS.ProcessEnv): ActionCommand {
  const value = required(input(env, "command"), inputName("command"));
  const command = actionCommands.find((candidate) => candidate === value);
  if (command === undefined) {
    throw invalid(inputName("command"), `must be one of ${actionCommands.join(", ")}`);
  }
  return command;
}

/** `text` parsed as a JSON object, or `undefined` for anything else. */
function jsonObject(text: string): Record<string, unknown> | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** What `repository-dispatch` needs. */
export interface RepositoryDispatchInputs {
  /** The Nibfin token; only for the GitHub client. */
  token: string;
  /** The repository the event goes to. */
  repository: Repo;
  eventType: string;
  /** The event's `client_payload`. */
  payload: Record<string, unknown>;
}

/**
 * The inputs of `repository-dispatch`: `token`, `repository` (`<owner>/<repo>`),
 * `event-type` and `payload`, a JSON object. A missing or invalid field is
 * `STAGE_INPUT_INVALID` naming the field, never its value.
 */
export function readRepositoryDispatchInputs(
  env: NodeJS.ProcessEnv,
): RepositoryDispatchInputs {
  const repository = readRepo(input(env, "repository"), inputName("repository"));
  const eventType = required(input(env, "event-type"), inputName("event-type"));
  const payload = jsonObject(required(input(env, "payload"), inputName("payload")));
  if (payload === undefined) {
    throw invalid(inputName("payload"), "must be a JSON object");
  }
  return {
    token: required(input(env, "token"), inputName("token")),
    repository,
    eventType,
    payload,
  };
}
