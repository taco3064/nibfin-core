// The few Cloudflare Workers APIs the Nibfin Worker uses, declared here instead of
// adding @cloudflare/workers-types, whose globals conflict with the Node types the
// rest of the repository is checked with.
declare module "cloudflare:workers" {
  /** A WebSocket accepted by a Durable Object with the hibernation API. */
  export interface HostSocket {
    send(message: string): void;
    close(code?: number, reason?: string): void;
    /** Keeps up to 16 KiB with the socket across hibernation. */
    serializeAttachment(value: unknown): void;
    deserializeAttachment(): unknown;
  }

  /** The key-value API of Durable Object storage (also on SQLite-backed objects). */
  export interface DurableObjectStorage {
    get<T>(key: string): Promise<T | undefined>;
    put(key: string, value: unknown): Promise<void>;
    delete(key: string): Promise<boolean>;
    list<T>(options: { prefix: string }): Promise<Map<string, T>>;
  }

  export interface DurableObjectState {
    readonly storage: DurableObjectStorage;
    acceptWebSocket(socket: HostSocket, tags?: string[]): void;
    getWebSockets(tag?: string): HostSocket[];
  }

  export interface DurableObjectStub {
    fetch(request: Request): Promise<Response>;
  }

  export interface DurableObjectNamespace {
    idFromName(name: string): unknown;
    get(id: unknown): DurableObjectStub;
  }

  export abstract class DurableObject<Env = unknown> {
    protected readonly ctx: DurableObjectState;
    protected readonly env: Env;
    constructor(ctx: DurableObjectState, env: Env);
  }
}
