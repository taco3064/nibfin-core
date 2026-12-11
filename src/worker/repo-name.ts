// The repository an MCP tool's `repo` argument names.
import { WorkerError } from "./http.ts";
import { repoName } from "./registry.ts";

/** `repo` as `owner/name`; only github.com has the App and the Worker. */
export function repository(repo: string): string {
  const parts = repo.split("/");
  if (parts.length === 3 && parts[0].toLowerCase() !== "github.com") {
    const message = "Nibfin works only with repositories on github.com, not on " +
      `${parts[0]}: the Nibfin App and Worker exist only there`;
    throw new WorkerError(400, "INVALID_ARGUMENT", message);
  }
  if (parts.length !== 2 && parts.length !== 3) {
    throw new WorkerError(400, "INVALID_ARGUMENT", "`repo` must be OWNER/REPO");
  }
  const [owner, name] = parts.slice(-2);
  return repoName(owner, name);
}
