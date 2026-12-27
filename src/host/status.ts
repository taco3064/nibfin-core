// The host's status feed, `status.json`: the Worker links, the station's concurrent
// jobs, the verification places and the running, waiting and held jobs (Proposal
// R5.43, R9.5, R9.23).
// It is rewritten on every change by a temporary file and a rename, so a reader always
// sees a whole file; `nibfin host status --follow` pushes each new version to gh-nibfin
// and the Dashboard.
import { renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { LinkState } from "./link.ts";
import type { HostSettings } from "./settings.ts";
import type { VerifyStage } from "../verify/line.ts";

export interface StatusJob {
  id: string;
  /** The named connection the job came from; absent for the default connection. */
  connection?: string;
  repo: string;
  issue?: number;
  sha?: string;
  stage: string;
  provider?: string;
  verifyStage?: VerifyStage;
  state: "running" | "held" | "waiting";
  code?: string;
  /** Why a held job waits: the original cause and the next step (R1.14, R5.43). */
  reason?: string;
  startedAt: string;
  log: string;
}

/** The Worker link of one connection. */
export interface LinkStatus {
  state: LinkState;
  since: string;
}

interface ConnectionStatus {
  id: string;
  slotLimit?: number;
  worker: LinkStatus;
  /** Why the connection's agent jobs are refused; absent when they are not. */
  code?: string;
}

export interface HostStatus {
  name: string;
  user: number;
  /** The default connection's link; absent when the host has none. */
  worker?: LinkStatus;
  /** The named connections; absent when there are none. */
  connections?: ConnectionStatus[];
  /** The station's concurrent jobs, one count for all providers (R5.79). */
  shared: { total: number; busy: number };
  providers: Record<string, { busy: number }>;
  /**
   * For readers that know only this field, until the release after the switch
   * (R5.105): every provider with the shared total and its own busy count.
   */
  slots: Record<string, { total: number; busy: number }>;
  verification: { total: number; busy: number };
  jobs: StatusJob[];
  updatedAt: string;
}

export function statusPath(dir: string): string {
  return join(dir, "status.json");
}

/**
 * The status of `settings`' host with `jobs`, those of every connection: agent jobs
 * count as busy concurrent jobs, and jobs that run a verification stage as busy
 * verification places, except while they wait for one. `worker` is the default
 * connection's link and `connections` the named ones.
 */
export function buildStatus(
  settings: HostSettings,
  worker: LinkStatus | undefined,
  jobs: StatusJob[],
  now: number,
  connections: ConnectionStatus[] = [],
): HostStatus {
  const holding = jobs.filter((job) => job.state !== "waiting");
  const agents = holding.filter((job) => job.provider !== undefined &&
    job.verifyStage === undefined && job.stage !== "route" && job.stage !== "finish");
  const providers = Object.fromEntries(settings.providers.map(({ name }) => [
    name,
    { busy: agents.filter((job) => job.provider === name).length },
  ]));
  const slots = Object.fromEntries(Object.entries(providers).map(
    ([name, { busy }]) => [name, { total: settings.slots, busy }]));
  return {
    name: settings.name,
    user: settings.user,
    ...(worker === undefined ? {} : { worker }),
    ...(connections.length === 0 ? {} : { connections }),
    shared: { total: settings.slots, busy: agents.length },
    providers,
    slots,
    verification: {
      total: settings.verificationSlots,
      busy: holding.filter((job) => job.verifyStage !== undefined).length,
    },
    jobs,
    updatedAt: new Date(now).toISOString(),
  };
}

/** Writes `status` to `path` atomically. */
export function writeStatus(path: string, status: HostStatus): void {
  const temporary = `${path}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(status, null, 2)}\n`, { mode: 0o644 });
  renameSync(temporary, path);
}
