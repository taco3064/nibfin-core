// The owner's App maintenance requests (R5.85, R5.88): whether the Worker holds a key
// GitHub accepts and how the App is set up, and pointing the App's webhook back at the
// Worker. The service has checked that the caller may make them.
import type { Config } from "./config.ts";
import {
  type AppIdentity,
  appIdentity,
  appInstallation,
  appJwt,
  type GitHubDeps,
  hookConfig,
  updateHookConfig,
} from "./github.ts";
import { json, log, WorkerError } from "./http.ts";
import { compareSecret } from "./signature.ts";

/** What these requests use of the Worker. */
interface Maintenance {
  config: Config;
  deps: GitHubDeps;
}

/**
 * The App JWT, or the key's state when there is none: `missing` without the key
 * secret, `invalid` when it is not a usable key.
 */
async function jwtOrState(
  { config, deps }: Maintenance,
): Promise<string | { key: "missing" | "invalid" }> {
  if (config.privateKey === "") {
    return { key: "missing" };
  }
  try {
    return await appJwt(config, deps.now());
  } catch (error) {
    if (error instanceof WorkerError && error.code === "APP_KEY_INVALID") {
      return { key: "invalid" };
    }
    throw error;
  }
}

/** The webhook URL GitHub should send this Worker's deliveries to. */
function webhookUrl(request: Request): string {
  return `${new URL(request.url).origin}/webhook`;
}

/**
 * `GET /app/status` (R5.85, R5.88): whether the Worker holds a key GitHub accepts,
 * and for a usable key the App's slug and id (from the same `GET /app` read that
 * checks the key), its webhook URL, whether it is this Worker's, how its
 * secret compares, and whether the App is installed on the Worker's account: the
 * organization for an organization Worker, otherwise the owner the caller was just
 * verified to be. Neither the key nor a secret is answered or logged.
 */
export async function appStatus(
  worker: Maintenance,
  request: Request,
  user: { login: string },
): Promise<Response> {
  const { config, deps } = worker;
  const workerUrl = webhookUrl(request);
  const jwt = await jwtOrState(worker);
  let answer: Record<string, unknown>;
  if (typeof jwt !== "string") {
    answer = { key: jwt.key, worker_url: workerUrl };
  } else {
    let app: AppIdentity;
    try {
      app = await appIdentity(deps, jwt);
    } catch (error) {
      if (!(error instanceof WorkerError && error.code === "APP_AUTH_REJECTED")) {
        throw error;
      }
      log("APP_STATUS_READ", { login: user.login, key: "rejected" });
      return json(200, { key: "rejected", worker_url: workerUrl });
    }
    const hook = await hookConfig(deps, jwt);
    const account = config.organization
      ? { login: config.owner, organization: true }
      : { login: user.login, organization: false };
    const installation = await appInstallation(deps, jwt, account);
    answer = {
      key: "usable",
      worker_url: workerUrl,
      app: { slug: app.slug, id: app.id },
      hook: {
        url: hook.url,
        url_matches: hook.url === workerUrl,
        secret: await compareSecret(config.webhookSecret, hook.secret),
      },
      ...installation,
    };
  }
  log("APP_STATUS_READ", { login: user.login, key: answer.key as string });
  return json(200, answer);
}

/**
 * `POST /app/sync` (R5.85, R5.88): points the App's webhook at this Worker with the
 * Worker's secret, then reads it back. A read-back that differs is
 * `502 APP_HOOK_NOT_SYNCED`.
 */
export async function appSync(
  worker: Maintenance,
  request: Request,
  user: { login: string },
): Promise<Response> {
  const { config, deps } = worker;
  const url = webhookUrl(request);
  const jwt = await jwtOrState(worker);
  if (typeof jwt !== "string" && jwt.key === "missing") {
    const message = "NIBFIN_APP_PRIVATE_KEY is not set";
    throw new WorkerError(500, "WORKER_CONFIG_MISSING", message);
  }
  if (typeof jwt !== "string") {
    const message = "The App private key cannot be used";
    throw new WorkerError(500, "APP_KEY_INVALID", message);
  }
  await updateHookConfig(deps, jwt, { url, secret: config.webhookSecret });
  const hook = await hookConfig(deps, jwt);
  const secret = await compareSecret(config.webhookSecret, hook.secret);
  if (hook.url !== url || secret === "mismatch") {
    log("APP_HOOK_NOT_SYNCED", { login: user.login, secret });
    const message = "The App webhook read back differs from this Worker";
    throw new WorkerError(502, "APP_HOOK_NOT_SYNCED", message);
  }
  log("APP_HOOK_SYNCED", { login: user.login, secret });
  return json(200, { state: "synced", url, secret });
}
