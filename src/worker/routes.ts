// The HTTP routes of the Nibfin Worker's Durable Object. Only `/webhook` (already
// signature-checked by the Worker) and `/live` (counts, and what busy slots work on
// only when the owner opted in) need no credential;
// `POST /hosts` takes a gh token or a one-time registration code and `/repos` a gh
// token. `/app/status`, `/app/sync`, `POST /hosts/codes`, `GET /hosts` and
// `DELETE /hosts/{user_id}/{name}` take the owner's gh token, everything else a host
// key; the key of a host registered with a code reaches only `/hosts/connect`,
// `/hosts/self` and the `token` and `done` of a job, and gets a token only for a
// verification stage running on it.
import type { HostRecord } from "./hosts.ts";
import { WorkerError } from "./http.ts";
import type { Service } from "./service.ts";

function notFound(): WorkerError {
  return new WorkerError(404, "NOT_FOUND", "No such endpoint");
}

/** What the request does with the owner's jobs, or undefined for an unknown one. */
function jobRoute(
  service: Service,
  request: Request,
  host: HostRecord,
  path: string,
): (() => Promise<Response>) | undefined {
  const { method } = request;
  const job = /^\/jobs\/([0-9a-f-]{36})\/(done|token)$/.exec(path);
  if (method === "POST" && path === "/jobs") {
    return () => service.addJob(request);
  }
  if (method === "GET" && path === "/status") {
    return () => service.status();
  }
  if (method === "POST" && job !== null) {
    return job[2] === "done"
      ? () => service.done(request, host, job[1])
      : () => service.token(host, job[1]);
  }
  return undefined;
}

async function hostRoute(
  service: Service,
  request: Request,
  method: string,
  path: string,
): Promise<Response> {
  const host = await service.host(request);
  if (method === "GET" && path === "/hosts/connect") {
    return service.connect(request, host);
  }
  if (method === "DELETE" && path === "/hosts/self") {
    return service.revoke(host);
  }
  const answer = jobRoute(service, request, host, path);
  if (answer === undefined) {
    throw notFound();
  }
  // A hosted operator must not see or change the owner's work (R5.100, R5.102): it
  // gets only what running its verification stages takes.
  if (host.code === true && !/^\/jobs\/[0-9a-f-]{36}\/(done|token)$/.test(path)) {
    const message = "A host registered with a code may not use this endpoint";
    throw new WorkerError(403, "HOST_NOT_ALLOWED", message);
  }
  return answer();
}

const hostPaths = /^\/(hosts\/connect|hosts\/self|jobs(\/.*)?|status)$/;

/** Answers one request to the Durable Object. */
export async function route(service: Service, request: Request): Promise<Response> {
  const { pathname: path } = new URL(request.url);
  const { method } = request;
  const repo = /^\/repos\/([^/]+)\/([^/]+)$/.exec(path);
  const hostOf = /^\/hosts\/(\d+)\/([^/]+)$/.exec(path);
  if (method === "POST" && path === "/webhook") {
    return service.webhook(request);
  }
  if (method === "GET" && path === "/live") {
    return service.live();
  }
  if (method === "POST" && path === "/hosts") {
    return service.checkIn(request);
  }
  if (method === "POST" && path === "/hosts/codes") {
    return service.createHostCode(request);
  }
  if (method === "GET" && path === "/hosts") {
    return service.hosts(request);
  }
  if (method === "DELETE" && hostOf !== null) {
    return service.revokeHost(request, hostOf[1], hostOf[2]);
  }
  if (method === "GET" && path === "/repos") {
    return service.repos(request);
  }
  if (method === "GET" && path === "/app/status") {
    return service.appStatus(request);
  }
  if (method === "POST" && path === "/app/sync") {
    return service.appSync(request);
  }
  if (repo !== null && (method === "PUT" || method === "DELETE")) {
    const [owner, name] = [repo[1], repo[2]].map(decodeURIComponent);
    return method === "PUT"
      ? service.register(request, owner, name)
      : service.unregister(request, owner, name);
  }
  if (hostPaths.test(path)) {
    return hostRoute(service, request, method, path);
  }
  throw notFound();
}
