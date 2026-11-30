// The part of the `ws` package (https://github.com/websockets/ws/blob/master/doc/ws.md)
// that nibfin-host and its tests use; the package ships no types of its own.
declare module "ws" {
  import { EventEmitter } from "node:events";
  import type {
    ClientRequest,
    IncomingMessage,
    OutgoingHttpHeaders,
    Server,
  } from "node:http";
  import type { Duplex } from "node:stream";

  export interface ClientOptions {
    headers?: OutgoingHttpHeaders;
    followRedirects?: boolean;
    maxPayload?: number;
    handshakeTimeout?: number;
  }

  export class WebSocket extends EventEmitter {
    constructor(url: string, options?: ClientOptions);
    readonly readyState: number;
    send(data: string | Buffer, options?: { binary?: boolean }): void;
    ping(): void;
    close(code?: number, reason?: string): void;
    terminate(): void;
    on(event: "open", listener: () => void): this;
    on(event: "message", listener: (data: Buffer, isBinary: boolean) => void): this;
    on(event: "pong", listener: () => void): this;
    on(event: "error", listener: (error: Error) => void): this;
    on(event: "close", listener: (code: number, reason: Buffer) => void): this;
    on(
      event: "unexpected-response",
      listener: (request: ClientRequest, response: IncomingMessage) => void,
    ): this;
  }

  export class WebSocketServer extends EventEmitter {
    constructor(options: { noServer: true } | { server: Server });
    handleUpgrade(
      request: IncomingMessage,
      socket: Duplex,
      head: Buffer,
      callback: (socket: WebSocket) => void,
    ): void;
    close(): void;
  }
}
