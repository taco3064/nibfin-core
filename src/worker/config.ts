// The Worker's settings. `gh nibfin setup` writes the required ones as Worker vars and
// secrets, and their names are the contract with it; the owner sets the optional ones by
// hand (README.md).
import type { DurableObjectNamespace } from "cloudflare:workers";
import { WorkerError } from "./http.ts";

/** The bindings, vars and secrets the Worker reads. */
export interface WorkerEnv {
  QUEUE: DurableObjectNamespace;
  NIBFIN_OWNER?: string;
  NIBFIN_OWNER_ID?: string;
  NIBFIN_OWNER_TYPE?: string;
  NIBFIN_APP_CLIENT_ID?: string;
  NIBFIN_APP_PRIVATE_KEY?: string;
  NIBFIN_WEBHOOK_SECRET?: string;
  /** Optional: `on` publishes what each busy slot works on in `/live`. */
  NIBFIN_LIVE_DETAILS?: string;
}

export interface Config {
  /** The login of the user or organization the Worker belongs to. */
  owner: string;
  ownerId: number;
  /** An organization Worker serves its members' hosts (R5.86). */
  organization: boolean;
  clientId: string;
  /**
   * The App key. It is empty only when `readConfig` was asked to tolerate a missing
   * key (the App maintenance endpoints, which report it); everywhere else a missing key
   * fails the request.
   */
  privateKey: string;
  webhookSecret: string;
  /**
   * Whether the owner opted in to `/live`, which needs no credential, naming the
   * repository, Issue and stage of each busy slot.
   */
  liveDetails: boolean;
}

type Name = Exclude<keyof WorkerEnv, "QUEUE">;

function value(env: WorkerEnv, name: Name): string {
  const found = env[name];
  if (found === undefined || found.trim() === "") {
    throw new WorkerError(500, "WORKER_CONFIG_MISSING", `${name} is not set`);
  }
  return found.trim();
}

function invalid(name: Name): WorkerError {
  return new WorkerError(500, "WORKER_CONFIG_INVALID", `${name} is not valid`);
}

/** The path prefix of the App maintenance endpoints, which work without the App key. */
const appPrefix = "/app/";

/** Whether a request to `path` may run while the App key is missing (R5.85, R5.88). */
export function keyOptional(path: string): boolean {
  return path.startsWith(appPrefix);
}

/**
 * The Worker's settings; a missing one is `500 WORKER_CONFIG_MISSING` and a malformed
 * one `500 WORKER_CONFIG_INVALID`, each naming the variable and never its value. With
 * `optionalKey`, a missing App key is an empty `privateKey` instead of an error. The
 * live details are on only when their setting is exactly `on`; anything else, a missing
 * value included, is off and never an error, so a typo publishes nothing.
 */
export function readConfig(env: WorkerEnv, optionalKey = false): Config {
  const owner = value(env, "NIBFIN_OWNER");
  const id = value(env, "NIBFIN_OWNER_ID");
  if (!/^[1-9]\d{0,15}$/.test(id)) {
    throw invalid("NIBFIN_OWNER_ID");
  }
  const type = value(env, "NIBFIN_OWNER_TYPE");
  if (type !== "User" && type !== "Organization") {
    throw invalid("NIBFIN_OWNER_TYPE");
  }
  return {
    owner,
    ownerId: Number(id),
    organization: type === "Organization",
    clientId: value(env, "NIBFIN_APP_CLIENT_ID"),
    privateKey:
      optionalKey && (env.NIBFIN_APP_PRIVATE_KEY ?? "").trim() === ""
        ? ""
        : value(env, "NIBFIN_APP_PRIVATE_KEY"),
    webhookSecret: value(env, "NIBFIN_WEBHOOK_SECRET"),
    liveDetails: env.NIBFIN_LIVE_DETAILS?.trim() === "on",
  };
}
