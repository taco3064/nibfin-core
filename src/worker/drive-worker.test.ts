// Test support that drives a fake Worker through its routes and sockets, like a host,
// GitHub or `gh nibfin` does. It holds no tests of its own.
import assert from "node:assert/strict";
import {
  type FakeSocket,
  type fakeWorker,
  installationId,
  type Reply,
  request,
} from "./fake-worker.test.ts";
import { HostSockets } from "./host-sockets.ts";
import { listHosts } from "./hosts.ts";
import { failure } from "./http.ts";
import { jobPrefix } from "./keys.ts";
import type { Job } from "./queue.ts";
import { route } from "./routes.ts";
import { slotCounts } from "./slot-counts.ts";

export type Worker = ReturnType<typeof fakeWorker>;

export { appKey } from "./fake-worker.test.ts";
export const userToken = "ghu_OWNER_TOKEN";

/** A `.nibfin/settings.json` holding `text`, as GitHub's contents endpoint answers it. */
export const fileReply = (text: string): Reply => ({
  status: 200,
  body: {
    type: "file",
    encoding: "base64",
    content: Buffer.from(text, "utf8").toString("base64"),
  },
});

/** Stores a limit of `repo` as read just now. */
export async function knownLimit(w: Worker, minutes = 60, repo = "acme/app") {
  const now = w.deps.clock.now;
  await w.storage.put(`limit:${repo}`, {
    attemptedAt: now,
    readAt: now,
    setting: { minutes },
  });
}

/** What GitHub answers while the Worker reads the `.nibfin/settings.json` of `repo`. */
export function settingRoutes(
  repo = "acme/app",
  file: Reply | Reply[] = { status: 404 },
  installation = 42,
): Record<string, Reply | Reply[]> {
  return {
    [`GET /repos/${repo}/installation`]: {
      status: 200,
      body: { id: installation, app_slug: "nibfin-acme" },
    },
    [`POST /app/installations/${installation}/access_tokens`]: {
      status: 201,
      body: { token: "ghs_x", expires_at: "2026-11-30T10:00:00Z" },
    },
    [`GET /repos/${repo}/contents/.nibfin/settings.json`]: file,
    [`GET /repos/${repo}/contents/.nibfin.json`]: { status: 404 },
  };
}

/** Waits for an event's background work, unless the test holds a read open. */
async function settled(w: Worker): Promise<void> {
  if (!w.state.holding) {
    await w.state.idle();
  }
}

/** The path of an endpoint of the fake Worker's installation. */
const prefixed = (path: string) =>
  path.startsWith("/installations/")
    ? path
    : `/installations/${installationId}${path}`;

export async function call(
  w: Worker,
  path: string,
  init: Parameters<typeof request>[1] = {},
): Promise<{ status: number; body: Record<string, unknown>; response: Response }> {
  let response: Response;
  try {
    response = await route(w.service, request(prefixed(path), init));
  } catch (error) {
    response = failure(error);
  }
  await settled(w);
  const text = await response.text();
  const body = (text === "" ? {} : JSON.parse(text)) as Record<string, unknown>;
  return { status: response.status, body, response };
}

/** The installation's hosts, slots and queue, counted as `/status` counts them. */
export async function counts(w: Worker) {
  const jobs = await w.storage.list<Job>({ prefix: jobPrefix });
  const online = await new HostSockets(w.installation, () => w.deps.now()).connected();
  const total = (await listHosts(w.storage)).length;
  return {
    hosts: { online: online.length, total },
    ...slotCounts([...jobs.values()], online),
  };
}

/**
 * Registers `repo` for the token's user. The one check that this installation covers it
 * is answered here, so that a test may script the reads of the repository's settings,
 * which ask the same path, with other installations or failures.
 */
export async function registerRepo(w: Worker, repo = "acme/app", token = userToken) {
  const real = w.deps.fetch;
  let checked = false;
  w.deps.fetch = (input, init) => {
    if (checked || !(input as string).endsWith(`/repos/${repo}/installation`)) {
      return real(input, init);
    }
    checked = true;
    const body = { id: installationId, app_slug: "nibfin-acme" };
    return Promise.resolve(Response.json(body));
  };
  try {
    return await call(w, `/repos/${repo}`, { method: "PUT", token });
  } finally {
    w.deps.fetch = real;
  }
}

export async function checkIn(
  w: Worker,
  name = "laptop",
  token = userToken,
): Promise<string> {
  const answer = await call(w, "/hosts", { method: "POST", token, json: { name } });
  assert.equal(answer.status, 201, JSON.stringify(answer.body));
  return answer.body.key as string;
}

export async function connect(
  w: Worker,
  key: string,
  slots: Record<string, number> = { claude: 1 },
  extra: Record<string, unknown> = {},
): Promise<FakeSocket> {
  const answer = await call(w, "/hosts/connect", {
    token: key,
    headers: { upgrade: "websocket" },
  });
  assert.equal(answer.status, 200);
  const socket = w.state.accepted.at(-1)?.socket as FakeSocket;
  await w.service.message(socket, JSON.stringify({ type: "hello", slots, ...extra }));
  await settled(w);
  return socket;
}

export const issuePayload = (number: number, extra: Record<string, unknown> = {}) => ({
  action: "labeled",
  sender: { login: "ann" },
  repository: { full_name: "acme/app" },
  issue: { number, labels: [{ name: "scope" }], ...extra },
  label: { name: "scope" },
});

export async function webhook(w: Worker, event: string, payload: unknown) {
  return call(w, "/webhook", {
    method: "POST",
    headers: { "x-github-event": event },
    body: JSON.stringify(payload),
  });
}

export async function addJob(w: Worker, key: string, json: Record<string, unknown>) {
  return call(w, "/jobs", { method: "POST", token: key, json });
}

export async function done(w: Worker, key: string, id: string, result = "done") {
  return call(w, `/jobs/${id}/done`, { method: "POST", token: key, json: { result } });
}

export const jobIds = (socket: FakeSocket) =>
  socket.messages().flatMap(({ type, id }) => (type === "job" ? [id] : []));
