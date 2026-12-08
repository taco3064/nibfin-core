// The Issue titles kept for the live details, and the list `/live` answers from them.
// A job carries no title, so the Worker takes it from the signed `issues` deliveries.
import type { DurableObjectStorage } from "cloudflare:workers";
import { titleChange } from "./events.ts";
import { type Job, subjectKey } from "./queue.ts";
import { isRegistered } from "./registry.ts";

/** The prefix of the kept Issue titles; the Issue's subject key follows it. */
const titlePrefix = "title:";
const titleKey = (repo: string, issue: number) =>
  `${titlePrefix}${subjectKey({ repo, subject: { issue } })}`;

/**
 * Keeps the title an `issues` delivery carries for a registered repository. With the
 * details off, a kept title is deleted instead, so that turning them on again cannot
 * show a title from before a rename. A title is never logged.
 */
export async function keepTitle(
  storage: DurableObjectStorage,
  liveDetails: boolean,
  eventName: string,
  payload: unknown,
): Promise<void> {
  const change = titleChange(eventName, payload);
  if (change === undefined || !(await isRegistered(storage, change.repo))) {
    return;
  }
  const key = titleKey(change.repo, change.issue);
  if (liveDetails && change.title !== undefined) {
    await storage.put(key, change.title);
  } else {
    await storage.delete(key);
  }
}

/** Removes every kept title of `repo`. */
export async function forgetTitles(
  storage: DurableObjectStorage,
  repo: string,
): Promise<void> {
  const prefix = `${titlePrefix}${repo.toLowerCase()}#`;
  for (const key of (await storage.list<string>({ prefix })).keys()) {
    await storage.delete(key);
  }
}

/**
 * What each busy slot works on, in arrival order. Each entry is built field by field,
 * so nothing else a job holds, such as its id or host, can reach the public answer.
 * The title is the kept one, if any; GitHub is never asked.
 */
export async function busyDetails(
  storage: DurableObjectStorage,
  busy: ReadonlyArray<Job & { provider: string }>,
) {
  return Promise.all(
    [...busy]
      .sort((a, b) => a.seq - b.seq)
      .map(async ({ provider, repo, subject, stage }) => {
        // Only Core's wake of an Issue (`POST /jobs`) queues a job that takes a slot.
        const { issue } = subject as { issue: number };
        const title = await storage.get<string>(titleKey(repo, issue));
        const named = title === undefined ? {} : { title };
        return { provider, repo, issue, ...named, stage };
      }),
  );
}
