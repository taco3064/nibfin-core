// What passes between the Nibfin Worker and a host's WebSocket: what a socket keeps,
// what a `hello` declares and the message that hands over a job.
import type { HostSocket } from "cloudflare:workers";
import { type Job, subjectFields } from "./queue.ts";

/** What a socket keeps across hibernation: its host and what its `hello` said. */
export interface Attachment {
  hostId: string;
  userId: number;
  /** Set by `hello`; a socket without it is not connected and gets no job. */
  slots?: Array<[string, number]>;
  /** The verification slots `hello` declared; a host of an earlier version has none. */
  verification?: number;
  /** Set when `hello` said that this host takes only verification stages. */
  verifyOnly?: true;
  /** When `hello` came. Worker code before the sign of life did not store it. */
  helloAt?: number;
  /** Whether the host said that it sends signs of life. */
  alive?: boolean;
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
