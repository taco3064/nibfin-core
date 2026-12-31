// The host's outbound WebSocket to one Nibfin Worker, one per connection (Proposal
// R5.97, R6.33): `hello` with the concurrent jobs and verification places the host
// declares to it, sent again when they change, then the jobs the Worker pushes. A
// protocol ping
// every 25 s and a 75 s silence check only notice a dead socket, which is then
// dropped and dialled again with backoff; they never start, re-run or retry a job.
// Cloudflare answers those pings without telling the Worker, so a sign of life goes
// with each ping once the Worker has offered to take it; a Worker of an earlier
// version makes no offer and would close the socket on the sign.
// The Worker's `hello` replay of unacked jobs is what continues the work (R4.56). A job
// the Worker took back while the host was away comes as a `stop` instead (R4.62).
import { WebSocket } from "ws";
import type { LogLine } from "../github/retry.ts";
import { aliveMessage } from "../worker/alive.ts";
import type { Runner } from "../worker/command.ts";
import { type HostJob, InvalidJob, isJobId, parseJob } from "./job.ts";
import type { Provider } from "./settings.ts";

/** What the link reacts to on one connection. */
export interface ConnectionEvents {
  open(): void;
  message(text: string): void;
  pong(): void;
  /** `status` is the HTTP status of a refused upgrade; `reason` the error, if any. */
  close(code: number, status: number | undefined, reason: string | undefined): void;
}

export interface Connection {
  send(text: string): void;
  ping(): void;
  terminate(): void;
}

/** Opens one connection to `url` with the host key as `Authorization`. */
export type Dial = (url: string, key: string, events: ConnectionEvents) => Connection;

/** Runs `fn` after `ms`; the returned function cancels it. */
export type After = (ms: number, fn: () => void) => () => void;

export const realAfter: After = (ms, fn) => {
  const timer = setTimeout(fn, ms);
  return () => clearTimeout(timer);
};

export type LinkState = "connecting" | "connected" | "key-refused";

export interface LinkDeps extends Declared {
  /** The installation's URL on the Worker: its https origin and path prefix. */
  base: string;
  key: string;
  /**
   * Set when the host has a runner for its owner's commands: what `hello` says of it,
   * and what a `command` message is handed to.
   */
  commands?: { runner: Runner; receive(message: Record<string, unknown>): void };
  dial: Dial;
  after: After;
  log: LogLine;
  onState(state: LinkState): void;
  onJob(job: HostJob): void;
  onInvalidJob(error: InvalidJob): void;
  /** The Worker took the job `id` back from this host, which must stop it. */
  onStop(id: string): void;
  /**
   * For which kinds of place a job waits in the Worker's queue for this host; it
   * replaces what the Worker said before.
   */
  onWaiting(waiting: { agent: boolean; verification: boolean }): void;
  /**
   * Whether the Worker says that this host, limited to repositories, may run their
   * agent jobs.
   */
  onStation(agentJobs: boolean): void;
  /** After each `hello` and each job message: a moment to continue held jobs. */
  onHostEvent(): void;
}

export const pingIntervalMs = 25_000;
export const silenceLimitMs = 75_000;
export const firstBackoffMs = 1_000;
export const maxBackoffMs = 60_000;
/** The Worker's close code for a revoked or replaced host key. */
const keyRefusedCode = 4001;

/**
 * The `ws` client: no redirects, a 1 MiB message limit. A refused upgrade (such as a
 * 401 for a revoked key) ends the handshake and reports its status with the close.
 */
export const dialWebSocket: Dial = (url, key, events) => {
  const socket = new WebSocket(url, {
    headers: { authorization: `Bearer ${key}` },
    followRedirects: false,
    maxPayload: 1 << 20,
    handshakeTimeout: 30_000,
  });
  let status: number | undefined;
  let reason: string | undefined;
  socket.on("unexpected-response", (_request, response) => {
    status = response.statusCode;
    socket.terminate();
  });
  socket.on("open", () => events.open());
  socket.on("message", (data, isBinary) => {
    events.message(isBinary ? "" : data.toString("utf8"));
  });
  socket.on("pong", () => events.pong());
  socket.on("error", (error) => {
    reason = error.message;
  });
  socket.on("close", (code) => events.close(code, status, reason));
  return {
    send: (text) => socket.send(text),
    ping: () => socket.ping(),
    terminate: () => socket.terminate(),
  };
};

/**
 * What a `hello` declares. The values `LinkDeps` is made with are declared until
 * `redeclare` says otherwise.
 */
export interface Declared {
  /** The agent jobs the connection may have at once; 0 for none. */
  jobs: number;
  /** The station's providers, in the settings' order. */
  providers: readonly Provider[];
  verificationSlots: number;
  /** Set while the connection takes only verification stages. */
  verifyOnly?: true;
  /** The ids of the connection's jobs that wait on the station for a place. */
  waitingJobs?: readonly string[];
  /**
   * The station's job limit over all connections, and whether they serve more than one
   * App installation.
   */
  whole?: { jobs: number; shared: boolean };
}

/**
 * The `hello` message: `station` with the shared job count and the providers in the
 * settings' order (R5.79), the number of verification places (R5.94), that this
 * host can send signs of life and takes notices of waiting jobs and, while the
 * connection takes only verification stages, `verifyOnly` (R5.102), the host's
 * runner when it has one and, while jobs wait on the station for a place, their ids in
 * `waitingJobs`, which only changes what the Worker shows, as does `whole`, the
 * station's limit and whether it is shared between installations. `slots` says the
 * same to a Worker that does not read `station`: it adds up the providers' counts, so
 * only the first one has the count. Without a job to take there is no `station`, whose
 * count must be at least 1.
 */
export function helloMessage(
  { jobs, providers, verificationSlots, verifyOnly, waitingJobs, whole }: Declared,
  runner?: Runner,
): string {
  const takes = jobs > 0 && providers.length > 0;
  const station = takes ? { jobs, providers } : undefined;
  const slots = Object.fromEntries(
    takes ? providers.map((name, at) => [name, at === 0 ? jobs : 0]) : [],
  );
  return JSON.stringify({
    type: "hello", station, slots, verification: verificationSlots, alive: true,
    waiting: true, verifyOnly, runner,
    // Left out while nothing waits.
    waitingJobs: waitingJobs?.length ? waitingJobs : undefined,
    whole,
  });
}

export class WorkerLink {
  readonly #deps: LinkDeps;
  #state: LinkState = "connecting";
  #connection: Connection | undefined;
  /** Counts dials, so a late event of an old connection is ignored. */
  #generation = 0;
  #backoff = firstBackoffMs;
  /** Whether the Worker offered, on this connection, to take signs of life. */
  #aliveOffered = false;
  #cancelPing: () => void = () => undefined;
  #cancelSilence: () => void = () => undefined;
  #cancelRedial: () => void = () => undefined;
  #stopped = false;
  #declared: Declared;
  /** The `hello` last sent. */
  #sent = "";

  constructor(deps: LinkDeps) {
    this.#deps = deps;
    this.#declared = deps;
  }

  /**
   * Takes what to declare from now on. A connected link sends a fresh `hello` when that
   * differs from the last one; any other sends it when it opens. A link stopped for good
   * has no socket left and sends nothing, though a job may still free a place after it.
   */
  redeclare(declared: Declared): void {
    this.#declared = declared;
    if (!this.#stopped && this.#state === "connected" && this.#hello() !== this.#sent) {
      this.#sendHello();
    }
  }

  #hello(): string {
    return helloMessage(this.#declared, this.#deps.commands?.runner);
  }

  #sendHello(): void {
    this.#sent = this.#hello();
    this.#connection!.send(this.#sent);
  }

  get state(): LinkState {
    return this.#state;
  }

  start(): void {
    this.#dial();
  }

  /** Closes the link for good (SIGTERM). Running job containers are not touched. */
  stop(): void {
    this.#stopped = true;
    this.#cancelTimers();
    this.#cancelRedial();
    this.#connection?.terminate();
    this.#connection = undefined;
  }

  /**
   * The Worker refused the host key (a 401, or close code 4001): the key was revoked
   * or replaced, so the link stops dialling until gh-nibfin restarts the host with a
   * new key (R6.33). Running jobs still finish.
   */
  refuse(): void {
    if (this.#state === "key-refused") {
      return;
    }
    this.#deps.log(
      "HOST_KEY_INVALID: the Worker refused the host key; it was revoked or replaced. " +
        "Register the station again with gh nibfin station add claude",
    );
    this.stop();
    this.#setState("key-refused");
  }

  #setState(state: LinkState): void {
    this.#state = state;
    this.#deps.onState(state);
  }

  #cancelTimers(): void {
    this.#cancelPing();
    this.#cancelSilence();
  }

  #dial(): void {
    if (this.#stopped) {
      return;
    }
    const generation = ++this.#generation;
    const current = () => generation === this.#generation && !this.#stopped;
    const url = `${this.#deps.base.replace(/^http/, "ws")}/hosts/connect`;
    this.#setState("connecting");
    this.#connection = this.#deps.dial(url, this.#deps.key, {
      open: () => current() && this.#opened(),
      message: (text) => current() && this.#message(text),
      pong: () => current() && this.#alive(),
      close: (code, status, reason) => current() && this.#closed(code, status, reason),
    });
  }

  #opened(): void {
    this.#backoff = firstBackoffMs;
    this.#aliveOffered = false;
    this.#setState("connected");
    this.#alive();
    this.#schedulePing();
    this.#sendHello();
    this.#deps.log("Connected to the Worker; sent hello");
    this.#deps.onHostEvent();
  }

  #schedulePing(): void {
    this.#cancelPing = this.#deps.after(pingIntervalMs, () => {
      this.#connection!.ping();
      if (this.#aliveOffered) {
        this.#connection!.send(aliveMessage);
      }
      this.#schedulePing();
    });
  }

  /** Any pong or message: the socket is alive for another 75 s. */
  #alive(): void {
    this.#cancelSilence();
    this.#cancelSilence = this.#deps.after(silenceLimitMs, () => {
      const seconds = silenceLimitMs / 1000;
      this.#deps.log(`No answer from the Worker for ${seconds} s; reconnecting`);
      this.#connection!.terminate();
    });
  }

  /**
   * The first `alive` of a connection is the Worker's offer and is answered with a sign
   * at once. Later ones are Cloudflare's answers to the signs; answering them would
   * loop.
   */
  #offered(): void {
    if (!this.#aliveOffered) {
      this.#aliveOffered = true;
      this.#connection!.send(aliveMessage);
    }
  }

  #message(text: string): void {
    this.#alive();
    let message: unknown;
    try {
      message = JSON.parse(text);
    } catch {
      message = undefined;
    }
    const record = message as Record<string, unknown> | null | undefined;
    if (record?.type === "alive") {
      this.#offered();
      return;
    }
    if (record?.type === "stop") {
      this.#stopJob(record.id);
      return;
    }
    if (record?.type === "waiting") {
      const { agent, verification } = record;
      this.#deps.onWaiting(
        { agent: agent === true, verification: verification === true });
      return;
    }
    if (record?.type === "station") {
      this.#deps.onStation(record.agentJobs === true);
      return;
    }
    if (record?.type === "command" && this.#deps.commands !== undefined) {
      this.#deps.commands.receive(record);
      return;
    }
    if (typeof record !== "object" || record === null || record.type !== "job") {
      this.#deps.log("Ignored a Worker message that is not a job");
      return;
    }
    try {
      this.#deps.onJob(parseJob(record));
    } catch (error) {
      this.#deps.onInvalidJob(error as InvalidJob);
    }
    this.#deps.onHostEvent();
  }

  /** The id names a path and a container, so only a UUID is acted on. */
  #stopJob(id: unknown): void {
    if (isJobId(id)) {
      this.#deps.onStop(id);
    } else {
      this.#deps.log("Ignored a stop without a valid job id");
    }
  }

  #closed(code: number, status: number | undefined, reason: string | undefined): void {
    this.#cancelTimers();
    this.#connection = undefined;
    if (code === keyRefusedCode || status === 401) {
      this.refuse();
      return;
    }
    const why = [`close ${code}`, status && `HTTP ${status}`, reason]
      .filter(Boolean)
      .join(", ");
    const delay = this.#backoff;
    this.#backoff = Math.min(this.#backoff * 2, maxBackoffMs);
    this.#deps.log(`Worker link closed (${why}); reconnecting in ${delay / 1000} s`);
    this.#setState("connecting");
    this.#cancelRedial = this.#deps.after(delay, () => this.#dial());
  }
}
