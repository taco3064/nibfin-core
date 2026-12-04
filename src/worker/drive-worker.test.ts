// Test support that drives a fake Worker through its routes and sockets, like a host,
// GitHub or `gh nibfin` does. It holds no tests of its own.
import assert from "node:assert/strict";
import { type FakeSocket, type fakeWorker, request } from "./fake-worker.test.ts";
import { failure } from "./http.ts";
import { route } from "./routes.ts";

export type Worker = ReturnType<typeof fakeWorker>;

export const ghToken = "gho_OWNER_TOKEN";

export async function call(
  w: Worker,
  path: string,
  init: Parameters<typeof request>[1] = {},
): Promise<{ status: number; body: Record<string, unknown>; response: Response }> {
  let response: Response;
  try {
    response = await route(w.service, request(path, init));
  } catch (error) {
    response = failure(error);
  }
  const text = await response.text();
  const body = (text === "" ? {} : JSON.parse(text)) as Record<string, unknown>;
  return { status: response.status, body, response };
}

export async function registerRepo(w: Worker, repo = "acme/app", token = ghToken) {
  return call(w, `/repos/${repo}`, { method: "PUT", token });
}

export async function checkIn(
  w: Worker,
  name = "laptop",
  token = ghToken,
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
