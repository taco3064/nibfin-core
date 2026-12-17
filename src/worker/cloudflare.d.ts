// The few Cloudflare Workers APIs the Nibfin Worker uses, declared here instead of
// adding @cloudflare/workers-types, whose globals conflict with the Node types the
// rest of the repository is checked with.

/**
 * The nibfin-core commit the Worker bundle was built from, which the image build
 * inserts as a string literal with `wrangler deploy --define`. A bundle built without
 * that define (tests, `wrangler dev`) has no such global at all.
 */
declare const NIBFIN_BUILD: string | undefined;

/**
 * `skills/scope/SKILL.md` and `skills/shape/SKILL.md` of that commit in base64, which
 * the image build inserts the same way; a bundle built without them has neither global.
 */
declare const NIBFIN_SCOPE_SKILL: string | undefined;
declare const NIBFIN_SHAPE_SKILL: string | undefined;

declare module "cloudflare:workers" {
  /** A WebSocket accepted by a Durable Object with the hibernation API. */
  export interface HostSocket {
    send(message: string): void;
    close(code?: number, reason?: string): void;
    /** Keeps up to 16 KiB with the socket across hibernation. */
    serializeAttachment(value: unknown): void;
    deserializeAttachment(): unknown;
  }

  /** A text and the answer Cloudflare gives to it without waking the object. */
  export interface AutoResponsePair {
    readonly request: string;
    readonly response: string;
  }

  /** The key-value API of Durable Object storage (also on SQLite-backed objects). */
  export interface DurableObjectStorage {
    get<T>(key: string): Promise<T | undefined>;
    put(key: string, value: unknown): Promise<void>;
    delete(key: string): Promise<boolean>;
    /** Atomically removes everything the object stored. */
    deleteAll(): Promise<void>;
    /** In key order, or the reverse of it; `start` is inclusive and `end` exclusive. */
    list<T>(
      options: {
        prefix?: string;
        limit?: number;
        start?: string;
        end?: string;
        reverse?: boolean;
      },
    ): Promise<Map<string, T>>;
  }

  export interface DurableObjectState {
    readonly storage: DurableObjectStorage;
    /** Lets `promise` go on after the answer, keeping the object until it settles. */
    waitUntil(promise: Promise<unknown>): void;
    acceptWebSocket(socket: HostSocket, tags?: string[]): void;
    getWebSockets(tag?: string): HostSocket[];
    /** Answers a message that equals the pair's request, on every accepted socket. */
    setWebSocketAutoResponse(pair: AutoResponsePair): void;
    /** When the socket last got an automatic answer, null if it never did. */
    getWebSocketAutoResponseTimestamp(socket: HostSocket): Date | null;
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
