// Shared test support for a job nibfin-host started: its environment, its route, its
// token source, and a recording job socket (`POST /jobs` answers), without any test of
// its own.
import type { ActingClient } from "../github/index.ts";
import type { WorkerScope } from "../route/dispatch.ts";
import { redactToken } from "./git.ts";
import type { HostAnswer, HostPost } from "./host-socket.ts";
import { readJobRoute, type WorkerRoute } from "./job-route.ts";
import type { TokenSource } from "./job-token.ts";

export const jobId = "0f0e0d0c-0b0a-4908-8706-050403020100";
export const mergeSha = "a".repeat(40);
// Must never exist: a test that keeps the default `post` would otherwise reach the live
// host when the tests run inside a Nibfin Job.
export const socketPath = "/nonexistent/host.sock";

/** A Worker-route environment for `job` (fields override an Issue route job). */
export function workerEnv(job: Record<string, unknown> = {}): NodeJS.ProcessEnv {
  return {
    NIBFIN_GITHUB_TOKEN: "ghs_envToken",
    NIBFIN_GITHUB_BOT: "nibfin-app[bot]",
    NIBFIN_HOST_SOCKET: socketPath,
    NIBFIN_JOB: JSON.stringify({
      id: jobId,
      repo: "acme/app",
      issue: 1,
      stage: "route",
      writers: [],
      unconditional: true,
      ...job,
    }),
  };
}

/** The route of `workerEnv(job)`. */
export function workerRoute(job: Record<string, unknown> = {}): WorkerRoute {
  return readJobRoute(workerEnv(job));
}

/** A token source that always holds `token`. */
export function fakeTokens(token: string): TokenSource {
  return {
    current: () => Promise.resolve(token),
    redact: (text) => redactToken(text, token),
  };
}

export interface FakeHost {
  /** The bodies sent to `POST /jobs`, in order. */
  wakes: Array<Record<string, unknown>>;
  post: HostPost;
}

export interface FakeWorker extends FakeHost {
  logs: string[];
  /** Dispatches through this job socket, as the job `workerRoute(job)`. */
  scope: WorkerScope;
}

/** A job's dispatch scope on `client`, with a recording job socket and log. */
export function fakeWorker(
  client: ActingClient,
  job: Record<string, unknown> = {},
): FakeWorker {
  const logs: string[] = [];
  const host = fakeHost();
  const scope: WorkerScope = {
    kind: "worker",
    client,
    socket: socketPath,
    job: workerRoute(job).job,
    log: (line) => logs.push(line),
    post: host.post,
  };
  return { ...host, logs, scope };
}

/**
 * A job socket that records each `POST /jobs` body and answers it with `answer`
 * (by default `202 queued`).
 */
export function fakeHost(
  answer: (body: Record<string, unknown>) => HostAnswer = () => ({
    status: 202,
    body: { state: "queued", id: "j-1" },
  }),
): FakeHost {
  const wakes: Array<Record<string, unknown>> = [];
  return {
    wakes,
    post: (socket, path, body) => {
      if (socket !== socketPath || path !== "/jobs") {
        throw new Error(`unexpected ${socket} ${path}`);
      }
      wakes.push(body as Record<string, unknown>);
      return Promise.resolve(answer(body as Record<string, unknown>));
    },
  };
}
