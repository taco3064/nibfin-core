// The offline limit a repository sets in its `.nibfin/settings.json`, read with an
// installation token that may only read Contents, which the Worker mints with the App
// JWT. Error text never carries a token, the JWT, the key or a secret.
import {
  defaultOfflineRequeueMinutes,
  offlineRequeueOf,
  type OfflineRequeueSetting,
} from "../config/offline-requeue.ts";
import { configFileName, legacyConfigFileName } from "../config/file-name.ts";
import { appJwt } from "./app-jwt.ts";
import type { Config } from "./config.ts";
import { contentsOf } from "./contents.ts";
import { mint } from "./github-app.ts";
import {
  call,
  type Call,
  type Caller,
  type GitHubDeps,
  record,
  unavailable,
} from "./github.ts";
import { WorkerError } from "./http.ts";

/** How long one attempt of a read of a repository's settings may take. */
export const settingTimeoutMs = 10_000;

/** What a repository's `.nibfin/settings.json` answer means for the offline limit. */
function settingOfContents(data: unknown): OfflineRequeueSetting {
  const file = contentsOf(data);
  if (file === undefined) {
    throw new WorkerError(502, "GITHUB_UNAVAILABLE", "GitHub returned no file");
  }
  if ("text" in file) {
    return offlineRequeueOf(file.text);
  }
  const notFile = file.problem === "not-file";
  return { problem: notFile ? "CONFIG_NOT_FILE" : "CONFIG_TOO_LARGE" };
}

/**
 * A reader of the offline limit that repositories (`owner/name`) set in the
 * `.nibfin/settings.json` of their default branch (R7.14). Without the App's installation
 * on a repository, or without the file, the default applies. Anything else GitHub does
 * not answer throws, so a failed read is never taken for a setting.
 *
 * Each read uses a token that may only read Contents. The reader keeps it in memory and
 * reuses it for the repositories of the same installation; it is never answered, stored
 * or logged. One read makes at most 4 calls: a repository without the settings file is
 * also asked for the old root file, to tell its owner to move it.
 */
export function settingReader(
  deps: GitHubDeps,
  config: Config,
): (repo: string) => Promise<OfflineRequeueSetting> {
  const tokens = new Map<number, string>();
  const timeoutMs = settingTimeoutMs;
  const absent = { minutes: defaultOfflineRequeueMinutes };
  return async (repo) => {
    const [owner, name] = repo.split("/");
    const jwt = await appJwt(config, deps.now());
    const path = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
    const read = async (what: string, auth: string, caller: Caller) => {
      const request: Call = { method: "GET", path: `${path}/${what}`, auth, timeoutMs };
      try {
        return await call(deps, request, true);
      } catch (error) {
        throw unavailable("Reading the repository's settings", error, caller);
      }
    };
    const installation = await read("installation", jwt, "app");
    if (installation.status === 404) {
      return absent;
    }
    const { id } = record(installation.data);
    if (typeof id !== "number") {
      throw new WorkerError(502, "GITHUB_UNAVAILABLE", "GitHub returned no installation");
    }
    let token = tokens.get(id);
    if (token === undefined) {
      const options = { permissions: { contents: "read" as const }, timeoutMs };
      token = (await mint(deps, jwt, id, options)).token;
      tokens.set(id, token);
    }
    const contents = (file: string) =>
      read(`contents/${file}`, token, "installation");
    const file = await contents(configFileName);
    if (file.status !== 404) {
      return settingOfContents(file.data);
    }
    const old = await contents(legacyConfigFileName);
    return old.status === 404 ? absent : { problem: "CONFIG_MOVED" };
  };
}
