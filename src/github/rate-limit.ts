// Whether the Nibfin account's GitHub rate limit stopped a run: from GitHub's own
// `GET /rate_limit` while the limit is still exhausted, or from a finished run's log
// once it may have reset.
import type { GitHubClient } from "./client.ts";
import { primaryLimitText, read } from "./errors.ts";
import { freshReads } from "./read-cache.ts";

/** A rate-limit resource that has no requests left, and when GitHub resets it. */
export interface ExhaustedLimit {
  resource: "core" | "graphql";
  reset: Date;
}

interface LimitResource {
  remaining?: unknown;
  reset?: unknown;
}

const resources = ["core", "graphql"] as const;

/**
 * The account's REST (`core`) or GraphQL limit when it has no requests left
 * (`remaining` 0), with its `reset` (epoch seconds) as a date; else `undefined`.
 * `GET /rate_limit` does not count against the limit. The read skips any kept answer,
 * so it sees GitHub's current state. A failed read is logged and returns `undefined`:
 * detection never stops a report.
 */
export async function readExhaustedLimit(
  client: GitHubClient,
  log: (line: string) => void,
): Promise<ExhaustedLimit | undefined> {
  let data: { resources?: Partial<Record<string, LimitResource>> };
  try {
    freshReads(client);
    ({ data } = await read("read the rate limit", () =>
      client.request("GET /rate_limit"),
    ));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    log(`Could not read the rate limit (${reason}); taken as not exhausted`);
    return undefined;
  }
  for (const resource of resources) {
    const { remaining, reset } = data.resources?.[resource] ?? {};
    if (remaining === 0 && typeof reset === "number" && Number.isFinite(reset)) {
      return { resource, reset: new Date(reset * 1000) };
    }
  }
  return undefined;
}

/** What GitHub writes when a request ran out of the account's limit. */
const githubLimitText = "API rate limit exceeded";

/**
 * Whether a run's log shows the account's primary rate limit: GitHub's own
 * `API rate limit exceeded` (for example from `actions/checkout`) or the text Core's
 * errors add for a primary limit (`primaryLimitText`).
 */
export function rateLimitedInLog(text: string): boolean {
  return text.includes(githubLimitText) || text.includes(primaryLimitText);
}
