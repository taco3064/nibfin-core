// The Worker's settings: the three values of the shared Nibfin App and, optionally, the
// installation `/live` summarizes, set as Worker secrets by whoever deploys the shared
// Worker (README.md).
import type { DurableObjectNamespace } from "cloudflare:workers";
import { log, WorkerError } from "./http.ts";

/** The bindings and secrets the Worker reads. */
export interface WorkerEnv {
  QUEUE: DurableObjectNamespace;
  NIBFIN_APP_CLIENT_ID?: string;
  NIBFIN_APP_PRIVATE_KEY?: string;
  NIBFIN_WEBHOOK_SECRET?: string;
  /** Not secret; set like one so that a deploy keeps it. */
  NIBFIN_LIVE_INSTALLATION?: string;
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
 * The id of the Owner's installation, whose slots `/live` summarizes (R9.57);
 * undefined for none. A value that is no installation id counts as none.
 */
export function liveInstallationOf(env: WorkerEnv): number | undefined {
  const found = env.NIBFIN_LIVE_INSTALLATION?.trim() ?? "";
  if (/^[1-9]\d{0,15}$/.test(found)) {
    return Number(found);
  }
  if (found !== "") {
    log("LIVE_INSTALLATION_INVALID");
  }
  return undefined;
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
