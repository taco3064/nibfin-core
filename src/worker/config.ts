// The Worker's settings: the three values of the shared Nibfin App and, optionally, the
// installation `/live` summarizes, set as Worker secrets by whoever deploys the shared
// Worker (README.md), and optionally the addresses of the in-chat view and of the docs
// site's text. Two more secrets serve only the MCP sign-in. One more, optional, limits a
// deployment to one user; the Worker config sets it as a plain variable.
import type { DurableObjectNamespace } from "cloudflare:workers";
import { log, WorkerError } from "./http.ts";

/** The bindings and secrets the Worker reads. */
export interface WorkerEnv {
  QUEUE: DurableObjectNamespace;
  NIBFIN_APP_CLIENT_ID?: string;
  NIBFIN_APP_PRIVATE_KEY?: string;
  NIBFIN_WEBHOOK_SECRET?: string;
  /** The App's OAuth client secret, for the MCP sign-in. */
  NIBFIN_APP_CLIENT_SECRET?: string;
  /** Random text of 32 characters or more; protects the stored MCP grants. */
  NIBFIN_MCP_GRANT_KEY?: string;
  /** Not secret; set like one so that a deploy keeps it. */
  NIBFIN_LIVE_INSTALLATION?: string;
  /** Not secret; set like one so that a deploy keeps it. The published in-chat view. */
  NIBFIN_MCP_APP_URL?: string;
  /**
   * Not secret; set like one so that a deploy keeps it. The `https:` URL of the docs
   * site's `llms-full.txt`, which the docs tools read (Proposal R14.24, R9.77).
   */
  NIBFIN_DOCS_URL?: string;
  /**
   * Not secret; a variable of the Worker config. The GitHub user id of the one user a
   * deployment serves, on its MCP paths and `/live` only.
   */
  NIBFIN_ONLY_USER?: string;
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
 * The GitHub user a deployment is limited to; undefined when the setting is absent. A
 * present value that is no user id, an empty one included, is
 * `500 WORKER_CONFIG_MISSING`: counting it as unset would serve everyone.
 */
export function onlyUserOf(env: WorkerEnv): number | undefined {
  if (env.NIBFIN_ONLY_USER === undefined) {
    return undefined;
  }
  const found = env.NIBFIN_ONLY_USER.trim();
  if (!/^[1-9]\d{0,15}$/.test(found)) {
    const message = "NIBFIN_ONLY_USER is not set to a GitHub user id";
    throw new WorkerError(500, "WORKER_CONFIG_MISSING", message);
  }
  return Number(found);
}

/** Whether this deployment serves the user `id`: every user, unless it names one. */
export function servesUser(env: WorkerEnv, id: number): boolean {
  const only = onlyUserOf(env);
  return only === undefined || only === id;
}

/**
 * A setting that holds an address: the trimmed value when it is an absolute `https:`
 * URL, else undefined. A set value that is none is logged by `invalidCode` alone.
 */
function httpsSetting(
  setting: string | undefined,
  invalidCode: string,
): string | undefined {
  const found = setting?.trim() ?? "";
  if (found === "") {
    return undefined;
  }
  try {
    if (new URL(found).protocol === "https:") {
      return found;
    }
  } catch {
    // Not a URL: counted as unset below.
  }
  log(invalidCode);
  return undefined;
}

/**
 * The address of the in-chat view gh-nibfin publishes (R9.37), an absolute `https:` URL;
 * undefined for none. A value that is no such URL counts as none, and is never logged.
 */
export const mcpAppUrlOf = (env: WorkerEnv) =>
  httpsSetting(env.NIBFIN_MCP_APP_URL, "MCP_APP_URL_INVALID");

/**
 * The address of the docs site's `llms-full.txt` (R9.77), an absolute `https:` URL;
 * undefined for none. A value that is no such URL counts as none, and is never logged.
 */
export const docsUrlOf = (env: WorkerEnv) =>
  httpsSetting(env.NIBFIN_DOCS_URL, "DOCS_URL_INVALID");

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

export interface McpConfig {
  clientId: string;
  clientSecret: string;
  grantKey: string;
}

const minGrantKey = 32;

/**
 * The settings of the MCP and OAuth routes only, so that a deployment without their
 * secrets keeps dispatching. A grant key too short to be random counts as not set.
 */
export function readMcpConfig(env: WorkerEnv): McpConfig {
  const config = {
    clientId: value(env, "NIBFIN_APP_CLIENT_ID"),
    clientSecret: value(env, "NIBFIN_APP_CLIENT_SECRET"),
    grantKey: value(env, "NIBFIN_MCP_GRANT_KEY"),
  };
  if (config.grantKey.length < minGrantKey) {
    const message = "NIBFIN_MCP_GRANT_KEY is not set to 32 characters or more";
    throw new WorkerError(500, "WORKER_CONFIG_MISSING", message);
  }
  return config;
}
