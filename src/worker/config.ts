// The Worker's settings. `gh nibfin setup` writes them as Worker vars and secrets; the
// names are the contract with it (README.md).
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
}

export interface Config {
  /** The login of the user or organization the Worker belongs to. */
  owner: string;
  ownerId: number;
  /** An organization Worker serves its members' hosts (R5.86). */
  organization: boolean;
  clientId: string;
  privateKey: string;
  webhookSecret: string;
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

/**
 * The Worker's settings; a missing one is `500 WORKER_CONFIG_MISSING` and a malformed
 * one `500 WORKER_CONFIG_INVALID`, each naming the variable and never its value.
 */
export function readConfig(env: WorkerEnv): Config {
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
    privateKey: value(env, "NIBFIN_APP_PRIVATE_KEY"),
    webhookSecret: value(env, "NIBFIN_WEBHOOK_SECRET"),
  };
}
