// The host's usage records, `usage.jsonl`: one line for each agent and verification
// job with the connection it belongs to and when it ran, for the hosting operator
// (Proposal R5.101). A record holds only ids, times and the kind of work: no
// repository, command, output or credential. Lines are only appended and never pruned.
import { appendFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { JobKind } from "./podman.ts";

export interface UsageRecord {
  /** The named connection's id; absent for the default connection. */
  connection?: string;
  job: string;
  kind: JobKind;
  startedAt: string;
  endedAt: string;
}

function usagePath(dir: string): string {
  return join(dir, "usage.jsonl");
}

export function appendUsage(dir: string, record: UsageRecord): void {
  appendFileSync(usagePath(dir), `${JSON.stringify(record)}\n`, { mode: 0o600 });
}

/**
 * The records grouped by connection. A job recorded twice, as when it was finished
 * again after a restart, counts once with its last line. A line that is not JSON is
 * left out, and so is everything when there is no file yet.
 */
export async function readUsage(dir: string) {
  let text = "";
  try {
    text = await readFile(usagePath(dir), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }
  const connections = new Map<string | undefined, Map<string, UsageRecord>>();
  for (const line of text.split("\n")) {
    let record: UsageRecord;
    try {
      record = JSON.parse(line) as UsageRecord;
    } catch {
      continue;
    }
    const jobs = connections.get(record.connection) ?? new Map<string, UsageRecord>();
    connections.set(record.connection, jobs.set(record.job, record));
  }
  return {
    connections: [...connections].map(([id, jobs]) => ({
      ...(id === undefined ? {} : { id }),
      jobs: [...jobs.values()].map(({ job, kind, startedAt, endedAt }) =>
        ({ job, kind, startedAt, endedAt })),
    })),
  };
}
