// The Worker's settings: the three values of the shared Nibfin App, set as Worker vars
// and secrets by whoever deploys the shared Worker (README.md).
import type { DurableObjectNamespace } from "cloudflare:workers";
import { WorkerError } from "./http.ts";

/** The bindings, vars and secrets the Worker reads. */
export interface WorkerEnv {
  QUEUE: DurableObjectNamespace;
  NIBFIN_APP_CLIENT_ID?: string;
  NIBFIN_APP_PRIVATE_KEY?: string;
  NIBFIN_WEBHOOK_SECRET?: string;
}

export interface Config {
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

/**
 * The Worker's settings; a missing one is `500 WORKER_CONFIG_MISSING`, naming the
 * variable and never its value.
 */
export function readConfig(env: WorkerEnv): Config {
  return {
    clientId: value(env, "NIBFIN_APP_CLIENT_ID"),
    privateKey: value(env, "NIBFIN_APP_PRIVATE_KEY"),
    webhookSecret: value(env, "NIBFIN_WEBHOOK_SECRET"),
  };
}
