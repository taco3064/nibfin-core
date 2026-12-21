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
export const alertPrefix = "alert:";
/** The CodeQL alerts of a repository that wait to be filed, matched without case. */
export const repoAlerts = (repo: string) => `${alertPrefix}${repo.toLowerCase()}:`;
/** The same alert's entries, one for each commit it was found on. */
export const alertNumberPrefix = (repo: string, number: number) =>
  `${repoAlerts(repo)}${number}:`;
/** A waiting alert; `commit` is `none` when its delivery named no commit. */
export const alertKey = (repo: string, number: number, commit: string) =>
  `${alertNumberPrefix(repo, number)}${commit}`;
/** The records of ended jobs; their keys sort by the time the job ended. */
export const recordPrefix = "rec:";
/** A time as keys hold it, so that they sort by it. */
const timeKey = (at: number) => String(Math.max(0, at)).padStart(15, "0");
export const recordKey = (record: JobRecord, id: string) =>
  `${recordPrefix}${timeKey(record.endedAt)}:${id}`;
/** The range of the records of the jobs that ended from `since` to before `until`. */
export const recordsBetween = (since: number, until?: number) => ({
  start: `${recordPrefix}${timeKey(since)}`,
  end: until === undefined ? "rec;" : `${recordPrefix}${timeKey(until)}`,
});
/** The last UTC day of an installation whose usage is counted or given up. */
export const countedKey = "meta:counted";
export const hostPrefix = "host:";
/** A registered host; its id is `<user id>:<name>`. */
export const hostKey = (id: string) => `${hostPrefix}${id}`;
/** Where the id of the host whose key has this hash is kept. */
export const keyIndex = (hash: string) => `key:${hash}`;
export const codePrefix = "code:";
/** An unspent registration code, by its hash. */
export const codeKey = (hash: string) => `${codePrefix}${hash}`;
/** The record of a host command, kept 24 hours. */
export const commandPrefix = "cmd:";
export const commandKey = (id: string) => `${commandPrefix}${id}`;
/** The prefix of a host's pending commands, one entry for each; the value is empty. */
export const commandHostPrefix = (hostId: string) => `cmdhost:${hostId}:`;
export const commandHostKey = (hostId: string, id: string) =>
  `${commandHostPrefix(hostId)}${id}`;
/** A command by when it was issued; the value is the id of its host. */
export const commandTimePrefix = "cmdtime:";
export const commandTimeKey = (createdAt: number, id: string) =>
  `${commandTimePrefix}${timeKey(createdAt)}:${id}`;
/** The range of the entries of the commands issued at `until` or earlier. */
export const commandTimesUntil = (until: number) =>
  // The end is the next time, so that every entry of `until` itself is inside.
  ({ start: commandTimePrefix, end: `${commandTimePrefix}${timeKey(until + 1)}` });
/** The id of the command that a time entry's key names. */
export const commandOfTimeKey = (key: string) => key.slice(key.lastIndexOf(":") + 1);
/** Set once the command records of an older build have their entries above. */
export const commandsIndexedKey = "meta:commands-indexed";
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
/** The limit of the workflow stage that a repository's verification line waits for. */
export const lineLimitPrefix = "linelimit:";
export const lineLimitKey = (repo: string) =>
  `${lineLimitPrefix}${repo.toLowerCase()}`;
export const limitPrefix = "limit:";
/** What is kept of the reads of a repository's offline limit. */
export const limitKey = (repo: string) => `${limitPrefix}${repo.toLowerCase()}`;
export const duePrefix = "due:";
/** A registered repository by when its offline limit is due to be read. */
export const dueKey = (at: number, repo: string) =>
  `${duePrefix}${timeKey(at)}:${repo.toLowerCase()}`;
/** The range of the entries that are due at `now`. */
export const dueRange = (now: number) =>
  ({ start: duePrefix, end: `${duePrefix}${timeKey(now + 1)}` });
export const diagPrefix = "diag:";
/** The problem of a registered repository's setting, for the admin. */
export const diagKey = (repo: string) => `${diagPrefix}${repo.toLowerCase()}`;
/** The same for each user who registered the repository, by user. */
export const diagUserPrefix = (userId: number) => `diagu:${userId}:`;
export const diagUserKey = (userId: number, repo: string) =>
  `${diagUserPrefix(userId)}${repo.toLowerCase()}`;

export const projectPrefix = "project:";
/** A project: its name, repositories and latest version. */
export const projectKey = (id: string) => `${projectPrefix}${id}`;
/** Where the id of a repository's one project is kept, by the repository's GitHub id. */
export const projectRepoKey = (repoId: number) => `projrepo:${repoId}`;
export const versionPrefix = (project: string) => `pver:${project}:`;
/** Who wrote a version of a project's Proposal, when and which ids; they sort by n. */
export const versionKey = (project: string, n: number) =>
  `${versionPrefix(project)}${String(n).padStart(10, "0")}`;
export const manifestPrefix = "pman:";
/** The hashes of a version's sections, in their order. */
export const manifestKey = (project: string, n: number) =>
  `${manifestPrefix}${project}:${n}`;
export const sectionPrefix = "psec:";
/** One section's content, by the hash of it. */
export const sectionKey = (project: string, hash: string) =>
  `${sectionPrefix}${project}:${hash}`;
/** What is known of the import a project holds in parts, before its first version. */
export const stagingKey = (project: string) => `pstage:${project}`;
export const partPrefix = "ppart:";
/** The text of part `n` of that import. */
export const partKey = (project: string, n: number) => `${partPrefix}${project}:${n}`;

// The keys of the usage object, which holds no installation's other data.

/** One installation's count of one UTC day. */
export const countKey = (day: string, installation: number) =>
  `count:${day}:${installation}`;
/** The range of every installation's counts of the days `from` to `to`. */
export const countRange = (from: string, to: string) =>
  // `;` follows `:`, so this end is just past every count of `to`.
  ({ start: `count:${from}`, end: `count:${to};` });
/** The total of one UTC day over all installations. */
export const totalKey = (day: string) => `total:${day}`;
export const totalRange = (from: string, to: string) =>
  ({ start: totalKey(from), end: `${totalKey(to)};` });
/** The last day whose counts are deleted. */
export const expiredKey = "meta:expired";
