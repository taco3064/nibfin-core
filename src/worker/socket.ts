// The two Cloudflare-only pieces of a WebSocket upgrade: the socket pair and the 101
// answer that hands the client end back to the host.
import type { HostSocket } from "cloudflare:workers";

export interface SocketPlatform {
  /** A connected pair: `[client, server]`. */
  pair: () => [HostSocket, HostSocket];
  upgrade: (client: HostSocket) => Response;
}

type Pair = new () => Record<0 | 1, HostSocket>;

export const cloudflareSockets: SocketPlatform = {
  pair: () => {
    const { WebSocketPair } = globalThis as unknown as { WebSocketPair: Pair };
    const pair = new WebSocketPair();
    return [pair[0], pair[1]];
  },
  upgrade: (client) =>
    new Response(null, { status: 101, webSocket: client } as ResponseInit),
};
