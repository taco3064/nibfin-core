// The HTTP routes of the Nibfin Worker's Durable Object. Only `/webhook` (already
// signature-checked by the Worker) and `/live` (counts, and what busy slots work on
// only when the owner opted in) need no credential;
// `/hosts` and `/repos` take a gh token, `/app/status` and `/app/sync` the owner's gh
// token, everything else a host key.
import { WorkerError } from "./http.ts";
import type { Service } from "./service.ts";

function notFound(): WorkerError {
  return new WorkerError(404, "NOT_FOUND", "No such endpoint");
}

async function hostRoute(
  service: Service,
  request: Request,
  method: string,
  path: string,
): Promise<Response> {
  const host = await service.host(request);
  const job = /^\/jobs\/([0-9a-f-]{36})\/(done|token)$/.exec(path);
  if (method === "GET" && path === "/hosts/connect") {
    return service.connect(request, host);
  }
  if (method === "DELETE" && path === "/hosts/self") {
    return service.revoke(host);
  }
  if (method === "POST" && path === "/jobs") {
    return service.addJob(request);
  }
  if (method === "GET" && path === "/status") {
    return service.status();
  }
  if (method === "POST" && job !== null) {
    return job[2] === "done"
      ? service.done(request, host, job[1])
      : service.token(host, job[1]);
  }
  throw notFound();
}

const hostPaths = /^\/(hosts\/connect|hosts\/self|jobs(\/.*)?|status)$/;

/** Answers one request to the Durable Object. */
export async function route(service: Service, request: Request): Promise<Response> {
  const { pathname: path } = new URL(request.url);
  const { method } = request;
  const repo = /^\/repos\/([^/]+)\/([^/]+)$/.exec(path);
  if (method === "POST" && path === "/webhook") {
    return service.webhook(request);
  }
  if (method === "GET" && path === "/live") {
    return service.live();
  }
  if (method === "POST" && path === "/hosts") {
    return service.checkIn(request);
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
