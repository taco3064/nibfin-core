// The job message the Nibfin Worker pushes to a host, checked before any of its
// values reaches an argument, a path or a request (src/worker/README.md, "Host
// messages").
import { repoPattern } from "../stages/next.ts";
import { type VerifyStage, verifyStageOf } from "../verify/line.ts";
import { isStage, type Stage } from "../worker/queue.ts";

export { isLight, isStage, type Stage } from "../worker/queue.ts";

/** One job as the Worker sent it, after `parseJob`. */
export interface HostJob {
  id: string;
  /** `owner/name`. */
  repo: string;
  /** The Issue, absent for a commit job and a verify job. */
  issue?: number;
  /** The commit of a commit job (route only). */
  sha?: string;
  stage: Stage;
  reason?: string;
  /** The provider whose slot the Worker took, for an agent stage. */
  provider?: string;
  assignee?: number | null;
  writers: string[];
  unconditional: boolean;
  /** Set on a `verify` job that runs one `run` stage in a verification slot. */
  verifyStage?: VerifyStage;
}

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const shaPattern = /^[0-9a-f]{40}$/;
/** Reasons and results: the Worker's short-code pattern. */
export const codePattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
/** Provider names, as the Worker takes them in `hello`. */
export const providerPattern = /^[a-z][a-z0-9-]{0,31}$/;
/** GitHub logins, as event senders appear in `writers`. */
const loginPattern = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}(\[bot\])?$/;

export function isJobId(value: unknown): value is string {
  return typeof value === "string" && uuidPattern.test(value);
}

export function isRepo(value: unknown): value is string {
  return typeof value === "string" && value.length <= 140 && repoPattern.test(value);
}

export function isCode(value: unknown): value is string {
  return typeof value === "string" && codePattern.test(value);
}

export function isIssueNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/** Whether `assignee` is absent, `null` or a user id. */
export function isAssignee(value: unknown): value is number | null | undefined {
  return value === undefined || value === null || isIssueNumber(value);
}

/** The run reference a failure comment names: the job id, which maps to the host log. */
export function jobReference(id: string): string {
  return `job ${id}`;
}

function isLogins(value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= 100 && value.every(
    (login) => typeof login === "string" && loginPattern.test(login),
  );
}

/** Why a message is not a usable job; `id` when the message had a valid one. */
export class InvalidJob extends Error {
  readonly code = "JOB_INVALID";
  readonly id: string | undefined;

  constructor(id: string | undefined, message: string) {
    super(message);
    this.name = "InvalidJob";
    this.id = id;
  }
}

function subjectOf(message: Record<string, unknown>, id: string, stage: Stage) {
  const { issue, sha } = message;
  if (stage === "verify") {
    if (issue !== undefined || sha !== undefined) {
      throw new InvalidJob(id, "a verify job names no Issue and no commit");
    }
    return {};
  }
  if (issue !== undefined && sha === undefined && isIssueNumber(issue)) {
    return { issue };
  }
  if (issue === undefined && typeof sha === "string" && shaPattern.test(sha)) {
    if (stage !== "route") {
      throw new InvalidJob(id, "only a route job may name a commit");
    }
    return { sha };
  }
  throw new InvalidJob(id, "the job names neither an Issue nor a commit");
}

/** The stage of a job that runs one on this host; only a `verify` job may have it. */
function hostStageOf(value: unknown, id: string, stage: Stage) {
  if (value === undefined) {
    return {};
  }
  const verifyStage = stage === "verify" ? verifyStageOf(value) : undefined;
  if (verifyStage === undefined) {
    throw new InvalidJob(id, "verifyStage is not a stage of a verify job");
  }
  return { verifyStage };
}

/**
 * The job in a `{"type": "job", ...}` message, or `InvalidJob`. Only the known
 * fields are kept, so `NIBFIN_JOB` carries nothing else the Worker sent.
 */
export function parseJob(message: Record<string, unknown>): HostJob {
  const { id, repo, stage, reason, provider, assignee, writers, unconditional } =
    message;
  if (!isJobId(id)) {
    throw new InvalidJob(undefined, "the job id is not a UUID");
  }
  if (!isRepo(repo)) {
    throw new InvalidJob(id, "repo is not <owner>/<name>");
  }
  if (!isStage(stage)) {
    throw new InvalidJob(id, "stage is not a Nibfin stage");
  }
  const subject = subjectOf(message, id, stage);
  if (reason !== undefined && !isCode(reason)) {
    throw new InvalidJob(id, "reason is not a short code");
  }
  if (provider !== undefined && !(typeof provider === "string" &&
    providerPattern.test(provider))) {
    throw new InvalidJob(id, "provider is not a provider name");
  }
  if (!isAssignee(assignee)) {
    throw new InvalidJob(id, "assignee is not a user id or null");
  }
  if (!isLogins(writers)) {
    throw new InvalidJob(id, "writers is not a list of logins");
  }
  if (typeof unconditional !== "boolean") {
    throw new InvalidJob(id, "unconditional is not a boolean");
  }
  const job: HostJob = {
    id,
    repo,
    ...subject,
    stage,
    writers,
    unconditional,
    ...hostStageOf(message.verifyStage, id, stage),
  };
  if (reason !== undefined) {
    job.reason = reason;
  }
  if (provider !== undefined) {
    job.provider = provider;
  }
  if (assignee !== undefined) {
    job.assignee = assignee;
  }
  return job;
}
