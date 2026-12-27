// The per-job channel between Core in a job container and nibfin-host: an HTTP server
// on a Unix socket in the job's `out` directory, mounted at `/nibfin/out/host.sock`.
// It is a socket file, never a port (Proposal R6.33), and answers three requests:
//
// - `POST /token`: this job's installation token from the Worker, so Core can renew
//   it during a long stage. It only ever yields this job's token, which covers the
//   job's repository and the registered repositories of the same App installation
//   (R4.33) and which Core in the container already holds.
// - `POST /jobs`: Core's wake after a stage, relayed to the Worker (R4.32). The host
//   key stays out of the container, so the host limits the relay to what Core's
//   continuation sends: any stage for the job's own repository, whose Issues the
//   job's token already writes, and only `route` without a reason for another
//   repository, which wakes an Issue Core blocks there. A `verify` wake names no
//   Issue and is only for the job's own repository; with `verifyStage` it asks for the
//   job that runs one stage in a verification slot. An Issue's title, which `/live`
//   shows, passes only with a wake of the job's own repository. A route reads GitHub
//   and does only what its state calls for (R1.11, R4.35), and repeated wakes merge
//   (R4.36).
// - `POST /limit`: in how many minutes a verification pass wants its repository's line
//   looked at again, relayed for this job only, and only when it is such a pass.
//
// Every request is logged as `{code, path, status}`, never with its body.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { rm } from "node:fs/promises";
import { basename, dirname } from "node:path";
import {
  type HostJob,
  isAssignee,
  isCode,
  isIssueNumber,
  isRepo,
  isStage,
} from "./job.ts";
import { usableTitle } from "../route/issue-title.ts";
import { verifyStageOf } from "../verify/line.ts";
import type { WorkerAnswer } from "./worker-api.ts";

/** The socket's name in the job's `out` directory. */
export const socketName = "host.sock";
/** Where the job container finds it. */
export const containerSocketPath = `/nibfin/out/${socketName}`;
/** The largest `POST /jobs` body the relay reads. */
export const maxBodyBytes = 4096;

export interface JobSocketDeps {
  job: HostJob;
  /** The Worker call, as `WorkerApi.call`. */
  call(method: string, path: string, body?: unknown): Promise<WorkerAnswer>;
  log(line: string): void;
}

export interface JobSocket {
  close(): Promise<void>;
}

/** What a job without a job socket closes in its place. */
export const noSocket: JobSocket = { close: () => Promise.resolve() };

class Refusal extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function readLimited(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > maxBodyBytes) {
      throw new Refusal(413, "BODY_TOO_LARGE", `The body is over ${maxBodyBytes} bytes`);
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * The wake in a `POST /jobs` body, with only its known fields, or a refusal. A title
 * that a job does not keep, or that comes with no Issue of the job's own repository, is
 * left out and never refuses the wake.
 */
export function wakeOf(text: string, job: HostJob): Record<string, unknown> {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    body = undefined;
  }
  const fields =
    (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>;
  const { repo, issue, stage, reason, assignee } = fields;
  const verifyStage = verifyStageOf(fields.verifyStage);
  // Only a verify wake may name a stage, and only a valid one.
  const hostStage = fields.verifyStage === undefined ||
    (stage === "verify" && verifyStage !== undefined);
  // A verify wake is of the repository, so it names nothing else.
  const subject = stage === "verify"
    ? issue === undefined && reason === undefined && assignee === undefined
    : isIssueNumber(issue);
  if (!isRepo(repo) || !subject || !hostStage || !isStage(stage) ||
    !(reason === undefined || isCode(reason)) || !isAssignee(assignee)) {
    throw new Refusal(400, "BODY_INVALID", "The body is not a wake {repo, issue, stage}");
  }
  const own = repo.toLowerCase() === job.repo.toLowerCase();
  if (!own && (stage !== "route" || reason !== undefined)) {
    throw new Refusal(
      403,
      "HOST_WAKE_OUT_OF_SCOPE",
      "Another repository may only be woken with a route and no reason",
    );
  }
  const title = own && stage !== "verify" ? usableTitle(fields.title) : undefined;
  return {
    repo,
    ...(issue === undefined ? {} : { issue }),
    stage,
    ...(reason === undefined ? {} : { reason }),
    ...(assignee === undefined ? {} : { assignee }),
    ...(title === undefined ? {} : { title }),
    ...(verifyStage === undefined ? {} : { verifyStage }),
  };
}

/** The minutes of a `POST /limit` body of a verification pass, or a refusal. */
function limitOf(text: string, job: HostJob): { minutes: number } {
  if (job.stage !== "verify" || job.verifyStage !== undefined) {
    const message = "Only a verification pass sets a limit";
    throw new Refusal(403, "HOST_LIMIT_OUT_OF_SCOPE", message);
  }
  let minutes: unknown;
  try {
    minutes = (JSON.parse(text) as { minutes?: unknown } | null)?.minutes;
  } catch {
    minutes = undefined;
  }
  if (!(Number.isSafeInteger(minutes) && (minutes as number) >= 1)) {
    throw new Refusal(400, "BODY_INVALID", "The body is not {minutes}");
  }
  return { minutes: minutes as number };
}

function send(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}

async function answer(request: IncomingMessage, deps: JobSocketDeps) {
  // A server request always has a URL.
  const path = request.url!;
  if (request.method === "POST" && path === "/token") {
    return deps.call("POST", `/jobs/${deps.job.id}/token`);
  }
  if (request.method === "POST" && path === "/jobs") {
    const wake = wakeOf(await readLimited(request), deps.job);
    return deps.call("POST", "/jobs", wake);
  }
  if (request.method === "POST" && path === "/limit") {
    const limit = limitOf(await readLimited(request), deps.job);
    return deps.call("POST", `/jobs/${deps.job.id}/limit`, limit);
  }
  const served = "Only POST /token, POST /jobs and POST /limit are served";
  throw new Refusal(404, "NOT_FOUND", served);
}

/**
 * Serves the job's channel at `path`. A leftover socket file is removed first. The
 * socket is bound by its name inside its directory, which keeps the path under the
 * 108-byte limit of Unix socket addresses; the bind happens synchronously, so the
 * working directory is back before any other code runs.
 */
export async function openJobSocket(
  path: string,
  deps: JobSocketDeps,
): Promise<JobSocket> {
  await rm(path, { force: true });
  const server = createServer((request, response) => {
    const url = request.url!;
    answer(request, deps).then(
      ({ status, body }) => {
        deps.log(JSON.stringify({ code: "HOST_SOCKET_RELAYED", path: url, status }));
        send(response, status, body);
      },
      (error: unknown) => {
        const refusal = error instanceof Refusal
          ? error
          : new Refusal(502, "HOST_WORKER_UNREACHABLE", (error as Error).message);
        const { code, status, message } = refusal;
        deps.log(JSON.stringify({ code, path: url, status }));
        send(response, status, { code, message });
      },
    );
  });
  const cwd = process.cwd();
  process.chdir(dirname(path));
  try {
    server.listen(basename(path));
  } finally {
    process.chdir(cwd);
  }
  await new Promise<void>((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
  });
  return {
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(path, { force: true });
    },
  };
}
