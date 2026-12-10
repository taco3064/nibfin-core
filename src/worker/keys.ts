// Every key and key prefix of the Worker's Durable Object storage, each defined once
// here for all modules that read, write, delete or list it. No prefix or fixed key may
// start another, so that listing one prefix never returns another's entries. Stored data
// depends on the exact text of each.
import type { JobRecord } from "./queue.ts";

export const jobPrefix = "job:";
export const jobKey = (id: string) => `${jobPrefix}${id}`;
/** The last arrival order given to a job. */
export const seqKey = "meta:seq";
/** Set while the installation is suspended; no job of it starts meanwhile. */
export const suspendedKey = "meta:suspended";
/** The App's bot account, kept with the slug it was looked up for. */
export const botKey = "meta:bot";
/** The prefix of a host's stop notices, one for each job it must stop. */
export const stopPrefix = (hostId: string) => `stop:${hostId}:`;
export const stopKey = (hostId: string, id: string) => `${stopPrefix(hostId)}${id}`;
/** The records of ended jobs; their keys sort by the time the job ended. */
export const recordPrefix = "rec:";
export const recordKey = (record: JobRecord, id: string) =>
  `${recordPrefix}${String(record.endedAt).padStart(15, "0")}:${id}`;
export const hostPrefix = "host:";
/** A registered host; its id is `<user id>:<name>`. */
export const hostKey = (id: string) => `${hostPrefix}${id}`;
/** Where the id of the host whose key has this hash is kept. */
export const keyIndex = (hash: string) => `key:${hash}`;
export const codePrefix = "code:";
/** An unspent registration code, by its hash. */
export const codeKey = (hash: string) => `${codePrefix}${hash}`;
export const repoPrefix = "repo:";
/**
 * The prefix of a repository's registrations, one for each user; the name is matched
 * without case, as GitHub does. No name holds a `:`, so it matches no other repository.
 */
export const repoRegistrants = (repo: string) => `${repoPrefix}${repo.toLowerCase()}:`;
export const repoKey = (repo: string, userId: number) =>
  `${repoRegistrants(repo)}${userId}`;
/** The prefix of the same registrations by user. */
export const userRepoPrefix = (userId: number) => `reg:${userId}:`;
export const userRepoKey = (userId: number, repo: string) =>
  `${userRepoPrefix(userId)}${repo.toLowerCase()}`;
export const limitPrefix = "limit:";
/** What is kept of the reads of a repository's offline limit. */
export const limitKey = (repo: string) => `${limitPrefix}${repo.toLowerCase()}`;
