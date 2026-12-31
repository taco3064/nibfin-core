// What passes between the Nibfin Worker and a host's WebSocket: what a socket keeps,
// what a `hello` declares and the message that hands over a job.
import type { HostSocket } from "cloudflare:workers";
import type { Runner } from "./command.ts";
import { type HostView, type Job, type Station, subjectFields } from "./queue.ts";
import type { Whole } from "./station-whole.ts";
import type { WaitingNotice } from "./waiting-notices.ts";

/** What a socket keeps across hibernation: its host and what its `hello` said. */
export interface Attachment {
  hostId: string;
  userId: number;
  /** Set by `hello`; a socket without it is not connected and gets no job. */
  slots?: Array<[string, number]>;
  /**
   * The shared job count `hello` declared. A host of an earlier version sends only
   * `slots`.
   */
  station?: Station;
  /** The verification slots `hello` declared; a host of an earlier version has none. */
  verification?: number;
  /** Set when `hello` said that this host takes only verification stages. */
  verifyOnly?: true;
  /** The runner `hello` declared, which the host's commands go to. */
  runner?: Runner;
  /** The jobs the last `hello` named as waiting on the station for a place. */
  waitingJobs?: string[];
  /** The station's whole job limit and whether it is shared, when `hello` said so. */
  whole?: Whole;
  /** When `hello` came. Worker code before the sign of life did not store it. */
  helloAt?: number;
  /** Whether the host said that it sends signs of life. */
  alive?: boolean;
  /**
   * Whether `hello` said that the host takes notices of waiting jobs. Absent on a
   * socket whose `hello` older Worker code took: it is not known, so they are sent.
   */
  takesNotices?: boolean;
  /** The notice of waiting jobs last sent on this socket; absent when not known. */
  notified?: WaitingNotice;
}

const providerPattern = /^[a-z][a-z0-9-]{0,31}$/;
const maxProviders = 16;
const maxSlots = 64;

/**
 * The verification slots a `hello` declares, 0 when it says nothing, or undefined when
 * it is not valid.
 */
export function verificationOf(value: unknown): number | undefined {
  if (value === undefined) {
    return 0;
  }
  return Number.isInteger(value) && (value as number) >= 0 &&
    (value as number) <= maxSlots
    ? (value as number)
    : undefined;
}

/**
 * Whether a `hello` says that the host takes only verification stages: `false` when it
 * says nothing, or undefined when it is not valid.
 */
export function verifyOnlyOf(value: unknown): boolean | undefined {
  return value === undefined ? false : value === true || undefined;
}

/** The slots per provider a `hello` declares, or undefined when it is not valid. */
export function slotsOf(value: unknown): Array<[string, number]> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const entries = Object.entries(value);
  const valid = entries.every(
    ([provider, count]) =>
      providerPattern.test(provider) &&
      Number.isInteger(count) &&
      (count as number) >= 0 &&
      (count as number) <= maxSlots,
  );
  return valid && entries.length <= maxProviders
    ? (entries as Array<[string, number]>)
    : undefined;
}

/**
 * The shared job count a `hello` declares, `null` when it says nothing, or undefined
 * when it is not valid.
 */
export function stationOf(value: unknown): Station | null | undefined {
  if (value === undefined) {
    return null;
  }
  const { jobs, providers } = (value ?? {}) as { jobs?: unknown; providers?: unknown };
  const valid =
    Number.isInteger(jobs) &&
    (jobs as number) >= 1 &&
    (jobs as number) <= maxSlots &&
    Array.isArray(providers) &&
    providers.length >= 1 &&
    providers.length <= maxProviders &&
    new Set(providers).size === providers.length &&
    providers.every((name) => typeof name === "string" && providerPattern.test(name));
  return valid
    ? { jobs: jobs as number, providers: providers as string[] }
    : undefined;
}

/**
 * What a host has by the `hello` kept in its socket. Without a shared count it is the
 * old form, with a number of slots for each provider: the shared count is their sum,
 * at most 64, and a provider with 0 counts as absent (R5.105). The old form is accepted
 * until the release after the switch to the shared App.
 */
export function declaredCounts(
  slots: ReadonlyArray<[string, number]>,
  station: Station | undefined,
): Pick<HostView, "station" | "slots"> {
  if (station !== undefined) {
    return {
      station,
      slots: station.providers.map((provider) => [provider, station.jobs] as const),
    };
  }
  const sum = slots.reduce((total, [, count]) => total + count, 0);
  const providers = slots.flatMap(([provider, count]) => (count > 0 ? [provider] : []));
  return { station: { jobs: Math.min(maxSlots, sum), providers }, slots };
}

export function attachmentOf(socket: HostSocket): Attachment | undefined {
  const value = socket.deserializeAttachment() as Attachment | null | undefined;
  return value ?? undefined;
}

export function closeQuietly(socket: HostSocket, code: number, reason: string): void {
  try {
    socket.close(code, reason);
  } catch {
    // Already closed: nothing is left to close.
  }
}

/**
 * What a limited station is told after each `hello`: it may run agent jobs, so it may
 * say `hello` again without `verifyOnly` and with its job count.
 */
export const stationMessage = JSON.stringify({ type: "station", agentJobs: true });

/** The message that hands a job to a host. */
export function jobMessage(job: Job): string {
  return JSON.stringify({
    type: "job",
    id: job.id,
    repo: job.repo,
    ...subjectFields(job.subject),
    stage: job.stage,
    reason: job.reason,
    provider: job.provider,
    assignee: job.assignee,
    writers: job.writers,
    unconditional: job.unconditional,
    verifyStage: job.verifyStage,
  });
}
