// The one import a project can hold in parts before its first version (Proposal
// R14.12): a record of how far it got, and each part's text under its own key. It is
// part of the project's Proposal and stays in the installation's object (R2.12). It
// asks GitHub nothing, and every caller holds the lock of `store.ts`.
import type { DurableObjectStorage } from "cloudflare:workers";
import { WorkerError } from "../http.ts";
import { partKey, stagingKey } from "../keys.ts";

export interface Staging {
  /** The number of parts the file has. */
  of: number;
  /** The GitHub id of the user who sends them. */
  by: number;
  /** The parts received, which are the first ones. */
  parts: number;
  /** The UTF-8 bytes and the newlines of those parts. */
  bytes: number;
  lines: number;
}

export const readStaging = (storage: DurableObjectStorage, project: string) =>
  storage.get<Staging>(stagingKey(project));

/**
 * Stores the last part `record` counts, with the record, as one batch. Part 1 also
 * deletes the higher parts of the staging it replaces.
 */
export async function storePart(
  storage: DurableObjectStorage,
  project: string,
  text: string,
  record: Staging,
  replaced: Staging | undefined,
): Promise<void> {
  const stale: Array<Promise<unknown>> = [];
  for (let n = record.parts + 1; n <= (replaced?.parts ?? 0); n += 1) {
    stale.push(storage.delete(partKey(project, n)));
  }
  await Promise.all([
    ...stale,
    storage.put(partKey(project, record.parts), text),
    storage.put(stagingKey(project), record),
  ]);
}

/** The parts received, joined in their order. */
export async function stagedText(
  storage: DurableObjectStorage,
  project: string,
  { parts }: Staging,
): Promise<string> {
  const texts: string[] = [];
  for (let n = 1; n <= parts; n += 1) {
    const text = await storage.get<string>(partKey(project, n));
    if (text === undefined) {
      // Only the removal of the installation deletes parts without the lock.
      const message = "The App has no such installation";
      throw new WorkerError(404, "INSTALLATION_UNKNOWN", message);
    }
    texts.push(text);
  }
  return texts.join("");
}

/**
 * Deletes a staging, if there is one. The deletions are issued here, for the caller to
 * await with its own writes, so that they are one batch with them.
 */
export function stagingDeletions(
  storage: DurableObjectStorage,
  project: string,
  staging: Staging | undefined,
): Array<Promise<unknown>> {
  if (staging === undefined) {
    return [];
  }
  return [
    ...Array.from({ length: staging.parts }, (_, i) =>
      storage.delete(partKey(project, i + 1))),
    storage.delete(stagingKey(project)),
  ];
}
