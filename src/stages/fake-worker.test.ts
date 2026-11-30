// Shared test support for the Worker route: a job environment, its route, and a
// recording job socket (`POST /jobs` answers), without any test of its own.
import type { HostAnswer, HostPost } from "./host-socket.ts";
import { readJobRoute, type WorkerRoute } from "./job-route.ts";

export const jobId = "0f0e0d0c-0b0a-4908-8706-050403020100";
export const mergeSha = "a".repeat(40);
export const socketPath = "/nibfin/out/host.sock";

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

/** The Worker route of `workerEnv(job)`. */
export function workerRoute(job: Record<string, unknown> = {}): WorkerRoute {
  return readJobRoute(workerEnv(job)) as WorkerRoute;
}

export interface FakeHost {
  /** The bodies sent to `POST /jobs`, in order. */
  wakes: Array<Record<string, unknown>>;
  post: HostPost;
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
