// Every key and key prefix of the Worker's Durable Object storage, each defined once
// here for all modules that read, write, delete or list it. No prefix or fixed key may
// start another, so that listing one prefix never returns another's entries. Stored data
// depends on the exact text of each.
import { type JobRecord, subjectKey } from "./queue.ts";

export const jobPrefix = "job:";
export const jobKey = (id: string) => `${jobPrefix}${id}`;
/** The last arrival order given to a job. */
export const seqKey = "meta:seq";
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
/** A repository's registration; the name is matched without case, as GitHub does. */
export const repoKey = (repo: string) => `${repoPrefix}${repo.toLowerCase()}`;
const titlePrefix = "title:";
/** The kept title of an Issue; the Issue's subject key follows the prefix. */
export const titleKey = (repo: string, issue: number) =>
  `${titlePrefix}${subjectKey({ repo, subject: { issue } })}`;
/** The prefix of the kept titles of one repository's Issues. */
export const repoTitlesPrefix = (repo: string) =>
  `${titlePrefix}${repo.toLowerCase()}#`;
export const limitPrefix = "limit:";
/** What is kept of the reads of a repository's offline limit. */
export const limitKey = (repo: string) => `${limitPrefix}${repo.toLowerCase()}`;
