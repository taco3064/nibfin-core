// The HTTP routes of an installation's Durable Object, each under
// `/installations/{installation_id}`. Only `/webhook` (already signature-checked by the
// Worker, which alone forwards it) and `/mine` and `/live` (which only the Worker
// sends) need no credential; `POST /hosts` takes a user access token of the Nibfin App
// or a one-time registration code, and `/repos`, `GET /hosts` and
// `DELETE /hosts/{user_id}/{name}` such a token, as do the `init` routes under
// `/repos`. `POST /hosts/codes` takes an
// installation admin's token and `GET /status` such a token or a host key, everything
// else a host key; the key of a host registered with a code reaches only
// `/hosts/connect`, `/hosts/self` and the `token`, `done` and `proposal` of a job, and
// gets a token only for a verification stage running on it and no Proposal. A code that
// names repositories gives a key that also reaches `POST /jobs` and a job's `limit`,
// and gets tokens and the Proposal for its own jobs of those repositories. Everything
// under `/projects` takes such a user access token (`proposal/routes.ts`).
// `POST /hosts/{user_id}/{name}/commands` and `GET /commands/{id}` take a user token,
// `POST /hosts/commands/{id}/started` and `.../done` the key of a host that was not
// registered with a code.
import type { HostRecord } from "./hosts.ts";
import { json, WorkerError } from "./http.ts";
import { hasUserToken } from "./identify.ts";
import type { InitStep } from "./init.ts";
import { adminHeader, userHeader } from "./my-installations.ts";
import { projectRoute } from "./proposal/routes.ts";
import type { Service } from "./service.ts";

export function notFound(): WorkerError {
  return new WorkerError(404, "NOT_FOUND", "No such endpoint");
}

/** The installation a path names and the endpoint after its prefix. */
export function installationPath(
  pathname: string,
): { installation: number; path: string } | undefined {
  const match = /^\/installations\/([1-9]\d{0,15})(\/.*)$/.exec(pathname);
  return match === null
    ? undefined
    : { installation: Number(match[1]), path: match[2] };
}

const initPath = /^\/repos\/([^/]+)\/([^/]+)\/init\/(plan|apply|readback)$/;

/** Whether `path`, after an installation's prefix, is one of `init`'s. */
export function isInitPath(path: string): boolean {
  return initPath.test(path);
}

/** What the request does with the installation's jobs; undefined for an unknown one. */
function jobRoute(
  service: Service,
  request: Request,
  host: HostRecord,
  installation: number,
  path: string,
): (() => Promise<Response>) | undefined {
  const { method } = request;
  const job = /^\/jobs\/([0-9a-f-]{36})\/(done|token|limit)$/.exec(path);
  const read = /^\/jobs\/([0-9a-f-]{36})\/proposal$/.exec(path);
  if (method === "POST" && path === "/jobs") {
    return () => service.addJob(request, host);
  }
  if (method === "GET" && path === "/status") {
    return () => service.status(installation, host);
  }
  if (method === "POST" && job?.[2] === "limit") {
    return () => service.limit(request, host, job[1]);
  }
  if (method === "POST" && job !== null) {
    return job[2] === "done"
      ? () => service.done(request, host, job[1])
      : () => service.token(installation, host, job[1]);
  }
  if (method === "GET" && read !== null) {
    return () => service.proposal(installation, host, read[1]);
  }
  return undefined;
}

async function hostRoute(
  service: Service,
  request: Request,
  installation: number,
  path: string,
): Promise<Response> {
  const { method } = request;
  const host = await service.host(request);
  if (method === "GET" && path === "/hosts/connect") {
    return service.connect(request, host);
  }
  if (method === "DELETE" && path === "/hosts/self") {
    return service.revoke(host, true);
  }
  const reported = /^\/hosts\/commands\/([0-9a-f-]{36})\/(done|started)$/;
  const command = reported.exec(path);
  if (method === "POST" && command !== null) {
    return command[2] === "done"
      ? service.commandDone(request, host, command[1])
      : service.commandStarted(request, host, command[1]);
  }
  const answer = jobRoute(service, request, host, installation, path);
  if (answer === undefined) {
    throw notFound();
  }
  // A hosted operator must not see or change the owner's work (R5.100, R5.102): it
  // gets only what running its verification stages takes.
  const open = /^\/jobs\/[0-9a-f-]{36}\/(done|token|proposal)$/;
  // A limited station also wakes the Issues of its repositories and sets the limit of
  // their verification passes.
  const limited = host.repos !== undefined && method === "POST" &&
    (path === "/jobs" || /^\/jobs\/[0-9a-f-]{36}\/limit$/.test(path));
  if (host.code === true && !open.test(path) && !limited) {
    const message = "A host registered with a code may not use this endpoint";
    throw new WorkerError(403, "HOST_NOT_ALLOWED", message);
  }
  return answer();
}

/** The paths that take a host key, but for `/status` with a user token. */
const hostPaths = new RegExp(
  "^/(hosts/connect|hosts/self|jobs(/.*)?|status|" +
    "hosts/commands/[0-9a-f-]{36}/(done|started))$");

/** Answers one request to the Durable Object. */
export async function route(service: Service, request: Request): Promise<Response> {
  const target = installationPath(new URL(request.url).pathname);
  if (target === undefined) {
    throw notFound();
  }
  const { installation, path } = target;
  const { method } = request;
  const repo = /^\/repos\/([^/]+)\/([^/]+)$/.exec(path);
  const hostOf = /^\/hosts\/(\d+)\/([^/]+)$/.exec(path);
  if (method === "POST" && path === "/webhook") {
    return service.webhook(installation, request);
  }
  if (/^\/projects(\/|$)/.test(path)) {
    const context = service.proposalContext(installation, request);
    const answer = await projectRoute(context, request, path);
    if (answer === undefined) {
      throw notFound();
    }
    return json(200, answer);
  }
  if (method === "GET" && path === "/mine") {
    const admin = request.headers.get(adminHeader) === "1";
    return service.mine(Number(request.headers.get(userHeader)), admin);
  }
  if (method === "GET" && path === "/live") {
    return service.live(installation);
  }
  if (method === "POST" && path === "/hosts") {
    return service.checkIn(installation, request);
  }
  if (method === "POST" && path === "/hosts/codes") {
    return service.createHostCode(installation, request);
  }
  if (method === "GET" && path === "/hosts") {
    return service.hosts(installation, request);
  }
  if (method === "DELETE" && hostOf !== null) {
    return service.revokeHost(installation, request, hostOf[1], hostOf[2]);
  }
  const issued = /^\/hosts\/(\d+)\/([^/]+)\/commands$/.exec(path);
  if (method === "POST" && issued !== null) {
    return service.issueCommand(installation, request, issued[1], issued[2]);
  }
  const command = /^\/commands\/([^/]+)$/.exec(path);
  if (method === "GET" && command !== null) {
    return service.command(installation, request, command[1]);
  }
  if ((method === "GET" || method === "POST") && path === "/repos") {
    return service.repos(installation, request);
  }
  if (repo !== null && (method === "PUT" || method === "DELETE")) {
    const [owner, name] = [repo[1], repo[2]].map(decodeURIComponent);
    return method === "PUT"
      ? service.register(installation, request, owner, name)
      : service.unregister(installation, request, owner, name);
  }
  const init = initPath.exec(path);
  if (method === "POST" && init !== null) {
    const [owner, name] = [init[1], init[2]].map(decodeURIComponent);
    return service.init(installation, request, owner, name, init[3] as InitStep);
  }
  // Any other bearer of `/status` is taken for a host key.
  if (method === "GET" && path === "/status" && hasUserToken(request)) {
    return service.userStatus(installation, request);
  }
  if (hostPaths.test(path)) {
    return hostRoute(service, request, installation, path);
  }
  throw notFound();
}
