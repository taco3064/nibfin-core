// Fakes of the Cloudflare platform and of GitHub for the Worker's tests: storage,
// hibernatable sockets, the Durable Object state and a scripted fetch.
import { generateKeyPairSync } from "node:crypto";
import type {
  AutoResponsePair,
  DurableObjectState,
  DurableObjectStorage,
  HostSocket,
} from "cloudflare:workers";
import type { Config } from "./config.ts";
import type { GitHubDeps } from "./github.ts";
import { installationState } from "./removal.ts";
import { Service } from "./service.ts";
import type { SocketPlatform } from "./socket.ts";

export class FakeStorage implements DurableObjectStorage {
  readonly data = new Map<string, unknown>();
  /**
   * The rows read and written: one for each `get`, also of a missing key, each entry a
   * `list` answers, each `put` and `delete` and each row `deleteAll` removes.
   */
  readonly rows = { read: 0, written: 0 };
  /** Also told the rows of each read, to count several storages in one place. */
  onRead: (rows: number) => void = () => {};

  private reads(rows: number): void {
    this.rows.read += rows;
    this.onRead(rows);
  }

  get<T>(key: string): Promise<T | undefined> {
    this.reads(1);
    const value = this.data.get(key);
    return Promise.resolve(value === undefined ? undefined : structuredClone(value) as T);
  }

  put(key: string, value: unknown): Promise<void> {
    this.rows.written += 1;
    this.data.set(key, structuredClone(value));
    return Promise.resolve();
  }

  delete(key: string): Promise<boolean> {
    this.rows.written += 1;
    return Promise.resolve(this.data.delete(key));
  }

  deleteAll(): Promise<void> {
    this.rows.written += this.data.size;
    this.data.clear();
    return Promise.resolve();
  }

  list<T>(
    { prefix = "", start = "", end, limit = Infinity, reverse = false }: Parameters<
      DurableObjectStorage["list"]
    >[0],
  ): Promise<Map<string, T>> {
    const keys = [...this.data.keys()]
      .filter((key) => key.startsWith(prefix) && key >= start &&
        (end === undefined || key < end))
      .sort();
    if (reverse) {
      keys.reverse();
    }
    keys.splice(limit);
    this.reads(keys.length);
    return Promise.resolve(
      new Map(keys.map((key) => [key, structuredClone(this.data.get(key)) as T])),
    );
  }
}

export class FakeSocket implements HostSocket {
  readonly sent: string[] = [];
  closed: { code?: number; reason?: string } | undefined;
  failSend = false;
  failClose = false;
  private attachment: unknown = null;

  send(message: string): void {
    if (this.failSend || this.closed !== undefined) {
      throw new Error("socket closed");
    }
    this.sent.push(message);
  }

  close(code?: number, reason?: string): void {
    if (this.failClose) {
      throw new Error("already closed");
    }
    this.closed = { code, reason };
  }

  serializeAttachment(value: unknown): void {
    this.attachment = structuredClone(value);
  }

  deserializeAttachment(): unknown {
    return structuredClone(this.attachment);
  }

  /** The messages sent, parsed. */
  messages(): Array<Record<string, unknown>> {
    return this.sent.map((line) => JSON.parse(line) as Record<string, unknown>);
  }
}

export class FakeState implements DurableObjectState {
  readonly storage = new FakeStorage();
  readonly accepted: Array<{ socket: FakeSocket; tags: string[] }> = [];
  /** The background work given to `waitUntil`. */
  readonly background: Array<Promise<unknown>> = [];
  /** When set, the drivers do not wait for the background work after an event. */
  holding = false;

  waitUntil(promise: Promise<unknown>): void {
    this.background.push(promise);
  }

  /** Waits until all background work, also what it starts, is done. */
  async idle(): Promise<void> {
    for (let done = 0; done < this.background.length;) {
      done = this.background.length;
      await Promise.all(this.background);
    }
  }

  acceptWebSocket(socket: HostSocket, tags: string[] = []): void {
    this.accepted.push({ socket: socket as FakeSocket, tags });
  }

  autoResponse: AutoResponsePair | undefined;
  /** When each socket last got an automatic answer; a test sets it for a sign. */
  readonly signs = new Map<HostSocket, number>();

  setWebSocketAutoResponse(pair: AutoResponsePair): void {
    this.autoResponse = pair;
  }

  getWebSocketAutoResponseTimestamp(socket: HostSocket): Date | null {
    const at = this.signs.get(socket);
    return at === undefined ? null : new Date(at);
  }

  /**
   * When set, a closed socket stays listed until `finishClosing`, as on Cloudflare
   * while the close handshake is still running.
   */
  lingerClosed = false;

  /** Ends the close handshake of every closed socket. */
  finishClosing(): void {
    this.lingerClosed = false;
  }

  getWebSockets(tag?: string): HostSocket[] {
    return this.accepted
      .filter((item) => this.lingerClosed || item.socket.closed === undefined)
      .filter((item) => tag === undefined || item.tags.includes(tag))
      .map((item) => item.socket);
  }
}

export const ownerId = 100;
/** The installation the fake Worker's object belongs to. */
export const installationId = 42;

/** An App key the Worker can sign with. */
export const appKey = generateKeyPairSync("rsa", { modulusLength: 2048 })
  .privateKey.export({ type: "pkcs1", format: "pem" })
  .toString();

export const appConfig: Config = {
  clientId: "Iv1.client",
  privateKey: appKey,
  webhookSecret: "WEBHOOK-SECRET-VALUE",
};

/** One scripted GitHub answer: a status and a JSON body, or a thrown network error. */
export type Reply = { status: number; body?: unknown } | "network";

export interface FetchCall {
  method: string;
  url: string;
  /** The query string, `?...`, or empty. */
  query: string;
  auth: string | null;
  body: unknown;
}

/**
 * A fetch answering by `METHOD path` from `routes`; a list is answered in order, its
 * last entry repeating. A route not listed is asked of `otherwise`, and an unknown one
 * answers 500.
 */
export function fakeFetch(
  routes: Record<string, Reply | Reply[]>,
  otherwise: (key: string) => Reply | undefined = () => undefined,
) {
  const calls: FetchCall[] = [];
  const used = new Map<string, number>();
  const fetch = (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input as string);
    const method = init?.method ?? "GET";
    const key = `${method} ${url.pathname}`;
    const headers = new Headers(init?.headers);
    calls.push({
      method,
      url: url.pathname,
      query: url.search,
      auth: headers.get("authorization"),
      body: init?.body === undefined ? undefined : JSON.parse(init.body as string),
    });
    const listed = routes[key] ?? otherwise(key) ?? { status: 500 };
    const replies = Array.isArray(listed) ? listed : [listed];
    const index = used.get(key) ?? 0;
    used.set(key, index + 1);
    const reply = replies[Math.min(index, replies.length - 1)];
    if (reply === "network") {
      return Promise.reject(new TypeError("fetch failed"));
    }
    const empty = reply.status === 204 ? null : "";
    const body = reply.body === undefined ? empty : JSON.stringify(reply.body);
    return Promise.resolve(new Response(body, { status: reply.status }));
  };
  return { fetch: fetch, calls };
}

export function fakeDeps(
  routes: Record<string, Reply | Reply[]> = {},
  start = 1_000_000,
  otherwise?: (key: string) => Reply | undefined,
): GitHubDeps & { calls: FetchCall[]; waits: number[]; clock: { now: number } } {
  const { fetch, calls } = fakeFetch(routes, otherwise);
  const waits: number[] = [];
  const clock = { now: start };
  return {
    fetch,
    calls,
    waits,
    clock,
    wait: (seconds) => {
      waits.push(seconds);
      return Promise.resolve();
    },
    now: () => clock.now,
  };
}

/** Sockets whose upgrade answers 200 with the client end kept for the test. */
export function fakeSockets(): Omit<SocketPlatform, "pair"> & {
  clients: FakeSocket[];
  pair: () => [FakeSocket, FakeSocket];
} {
  const clients: FakeSocket[] = [];
  return {
    clients,
    pair: (): [FakeSocket, FakeSocket] => {
      const client = new FakeSocket();
      clients.push(client);
      return [client, new FakeSocket()];
    },
    upgrade: () => new Response(null, { status: 200 }),
  };
}

/** Cloudflare's global of the same name, which Node does not have. */
export class FakeResponsePair implements AutoResponsePair {
  readonly request: string;
  readonly response: string;

  constructor(request: string, response: string) {
    this.request = request;
    this.response = response;
  }
}

/**
 * What GitHub answers while the Worker identifies a user of installation `id`. Its
 * account is named `acme`, like the owner of the tests' repositories: an organization
 * with `organization`, otherwise the personal account of the user `ownerId`.
 */
export function installationRoutes(
  organization = false,
  id = installationId,
): Record<string, Reply> {
  const account = organization
    ? { id: 900, login: "acme", type: "Organization" }
    : { id: ownerId, login: "acme", type: "User" };
  return {
    [`GET /app/installations/${id}`]: { status: 200, body: { id, account } },
    "GET /user/installations": {
      status: 200,
      body: { total_count: 1, installations: [{ id }] },
    },
  };
}

/**
 * What GitHub answers while the Worker checks a `PUT /repos` of any repository: the
 * user may write to it and installation `id` covers it.
 */
export const writableRepo = (id = installationId) => (key: string): Reply | undefined => {
  const match = /^GET \/repos\/([^/]+)\/([^/]+)(\/installation)?$/.exec(key);
  if (match === null) {
    return undefined;
  }
  const body = match[3] === undefined
    ? { full_name: `${match[1]}/${match[2]}`, permissions: { push: true } }
    : { id, app_slug: "nibfin-acme" };
  return { status: 200, body };
};

/** A Worker service over fakes, with helpers to drive it like a host or GitHub. */
export function fakeWorker(
  options: {
    config?: Config;
    routes?: Record<string, Reply | Reply[]>;
    /** Puts the installation on an organization instead of a user. */
    organization?: boolean;
  } = {},
) {
  const state = new FakeState();
  const routes = {
    ...installationRoutes(options.organization),
    ...options.routes,
  };
  const deps = fakeDeps(routes, undefined, writableRepo());
  const sockets = fakeSockets();
  const installation = installationState(state);
  const service = new Service(
    installation, options.config ?? appConfig, deps, sockets);
  // What a test seeds goes through `storage`, as the Worker keeps what it has read.
  const { storage } = installation;
  return { state, installation, storage, deps, sockets, service };
}

export const request = (
  path: string,
  init: RequestInit & { token?: string; json?: unknown } = {},
): Request => {
  const headers = new Headers(init.headers);
  if (init.token !== undefined) {
    headers.set("authorization", `Bearer ${init.token}`);
  }
  return new Request(`https://worker.example${path}`, {
    method: init.method ?? "GET",
    headers,
    body: init.json === undefined ? init.body : JSON.stringify(init.json),
  });
};
