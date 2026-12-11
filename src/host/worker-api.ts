// nibfin-host's HTTP calls to its owner's Nibfin Worker: the job token, the job's
// `done` and Core's after-stage wake (src/worker/README.md). Each sends the host key
// only as `Authorization` to the Worker's origin and refuses redirects.
import { maxRetries, type LogLine, type Wait } from "../github/retry.ts";
import { HostError } from "./errors.ts";
import { isCode, isJobId } from "./job.ts";

/** The Worker's answer: its status and its JSON body (`null` when it sent none). */
export interface WorkerAnswer {
  status: number;
  body: unknown;
}

/** The App bot the host and Core write as (R4.34, R4.60). */
export interface Bot {
  login: string;
  id: number;
}

/** `POST /jobs/{id}/token`'s answer. */
export interface JobToken {
  token: string;
  /** When the token expires, as epoch milliseconds. */
  expiresAt: number;
  bot: Bot;
}

/** `GET /jobs/{id}/proposal`'s Proposal: the current version of a project's. */
export interface JobProposal {
  project: { id: string; name: string };
  version: number;
  markdown: string;
}

/** The Worker exports at most 1 MiB; a little more is still read. */
const maxProposalBytes = 1024 * 1024 + 64 * 1024;

function isProposal(value: unknown): value is JobProposal {
  const { project, version, markdown } = (value ?? {}) as Record<string, unknown>;
  const { id, name } = (project ?? {}) as Record<string, unknown>;
  // A project's id is a UUID, as a job's is.
  return isJobId(id) && typeof name === "string" && Number.isSafeInteger(version) &&
    (version as number) > 0 && typeof markdown === "string" &&
    Buffer.byteLength(markdown) <= maxProposalBytes;
}

/** A Worker call that did not succeed; `status` is absent when no answer came. */
export class WorkerCallError extends HostError {
  readonly status: number | undefined;

  constructor(code: string, message: string, status?: number, cause?: unknown) {
    super(code, message, cause);
    this.name = "WorkerCallError";
    this.status = status;
  }
}

export interface WorkerApiDeps {
  /** The installation's URL on the Worker: its https origin and path prefix. */
  base: string;
  key: string;
  fetch: typeof fetch;
  wait: Wait;
  log: LogLine;
}

/** How long one try of a Worker call may take before it counts as failed. */
const callTimeoutMs = 60_000;

const botLoginPattern = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\[bot\]$/;

async function bodyOf(response: Response): Promise<unknown> {
  const text = await response.text();
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

function codeOfBody(body: unknown): string | undefined {
  const code = (body as { code?: unknown } | null)?.code;
  return isCode(code) ? code : undefined;
}

export class WorkerApi {
  readonly #deps: WorkerApiDeps;

  constructor(deps: WorkerApiDeps) {
    this.#deps = deps;
  }

  async #try(
    method: string,
    path: string,
    body: unknown,
    signal: AbortSignal | undefined,
  ): Promise<WorkerAnswer> {
    const timeout = AbortSignal.timeout(callTimeoutMs);
    const response = await this.#deps.fetch(`${this.#deps.base}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.#deps.key}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: "error",
      signal: signal === undefined ? timeout : AbortSignal.any([signal, timeout]),
    });
    return { status: response.status, body: await bodyOf(response) };
  }

  /**
   * One call. Any failure (no answer, or a status other than 2xx) is retried up to
   * `maxRetries` times with k² s waits, the R4.37 model; the waits belong to this
   * call. Returns the last answer, or throws `HOST_WORKER_UNREACHABLE` when the last
   * try got none. Aborting `signal` ends the try under way and makes no further one.
   */
  async call(
    method: string,
    path: string,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<WorkerAnswer> {
    let last: WorkerAnswer | Error;
    let tries = 0;
    const aborted = () => signal?.aborted === true;
    for (let k = 0; ; k += 1) {
      tries += 1;
      try {
        last = await this.#try(method, path, body, signal);
      } catch (error) {
        last = error instanceof Error ? error : new Error(String(error));
      }
      const ok = !(last instanceof Error) && last.status < 300;
      if (ok || k === maxRetries || aborted()) {
        break;
      }
      const what = last instanceof Error
        ? last.message
        : `${last.status} ${codeOfBody(last.body) ?? ""}`.trim();
      const seconds = (k + 1) * (k + 1);
      this.#deps.log(
        `Worker ${method} ${path} (retry ${k + 1} of ${maxRetries}): ${what}; ` +
          `waiting ${seconds} s`,
      );
      await this.#deps.wait(seconds);
      if (aborted()) {
        break;
      }
    }
    if (last instanceof Error) {
      throw new WorkerCallError(
        "HOST_WORKER_UNREACHABLE",
        `Worker ${method} ${path} got no answer after ${tries} tries: ` +
          last.message,
        undefined,
        last,
      );
    }
    return last;
  }

  /** `call` that throws `WorkerCallError` with the Worker's code unless it got a 2xx. */
  async #required(method: string, path: string, body?: unknown): Promise<unknown> {
    const answer = await this.call(method, path, body);
    if (answer.status >= 300) {
      const code = codeOfBody(answer.body) ?? "HOST_WORKER_ANSWER_INVALID";
      throw new WorkerCallError(
        code,
        `Worker ${method} ${path} answered ${answer.status} ${code}`,
        answer.status,
      );
    }
    return answer.body;
  }

  /** The job's installation token and the App bot (R4.33, R4.60). */
  async token(id: string): Promise<JobToken> {
    const body = await this.#required("POST", `/jobs/${id}/token`);
    const { token, expires_at: expires, bot } = (body ?? {}) as Record<string, unknown>;
    const { login, id: botId } = (bot ?? {}) as Record<string, unknown>;
    const expiresAt = typeof expires === "string" ? Date.parse(expires) : NaN;
    if (typeof token !== "string" || !/^[\x21-\x7e]+$/.test(token) ||
      Number.isNaN(expiresAt) || typeof login !== "string" ||
      !botLoginPattern.test(login) || !Number.isSafeInteger(botId)) {
      throw new WorkerCallError(
        "HOST_WORKER_ANSWER_INVALID",
        `Worker POST /jobs/${id}/token answered without a usable token and bot`,
        200,
      );
    }
    return { token, expiresAt, bot: { login, id: botId as number } };
  }

  /**
   * The Proposal of the project the job's repository belongs to, or undefined without
   * one (R14.10). A Worker that has no such endpoint yet has no Proposals either.
   */
  async proposal(id: string): Promise<JobProposal | undefined> {
    let body: unknown;
    try {
      body = await this.#required("GET", `/jobs/${id}/proposal`);
    } catch (error) {
      const { status, code } = error as WorkerCallError;
      if (status === 404 && code === "NOT_FOUND") {
        this.#deps.log("The Worker has no Proposal endpoint; the job runs without one");
        return undefined;
      }
      throw error;
    }
    const { proposal } = (body ?? {}) as Record<string, unknown>;
    if (proposal === null) {
      return undefined;
    }
    if (!isProposal(proposal)) {
      throw new WorkerCallError(
        "HOST_WORKER_ANSWER_INVALID",
        `Worker GET /jobs/${id}/proposal answered without a usable Proposal`,
        200,
      );
    }
    return proposal;
  }

  /** Acks the job with `result` (idempotent at the Worker). */
  async done(id: string, result: string): Promise<void> {
    await this.#required("POST", `/jobs/${id}/done`, { result });
  }
}
