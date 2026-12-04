// The Cloudflare-only pieces of the host WebSockets: the socket pair and the 101 answer
// of an upgrade, and the pair of texts Cloudflare answers without waking the object.
import type { AutoResponsePair, HostSocket } from "cloudflare:workers";

export interface SocketPlatform {
  /** A connected pair: `[client, server]`. */
  pair: () => [HostSocket, HostSocket];
  upgrade: (client: HostSocket) => Response;
}

type Pair = new () => Record<0 | 1, HostSocket>;
type ResponsePair = new (request: string, response: string) => AutoResponsePair;

export function autoResponsePair(request: string, response: string): AutoResponsePair {
  const { WebSocketRequestResponsePair } = globalThis as unknown as {
    WebSocketRequestResponsePair: ResponsePair;
  };
  return new WebSocketRequestResponsePair(request, response);
}

export const cloudflareSockets: SocketPlatform = {
  pair: () => {
    const { WebSocketPair } = globalThis as unknown as { WebSocketPair: Pair };
    const pair = new WebSocketPair();
    return [pair[0], pair[1]];
  },
  upgrade: (client) =>
    new Response(null, { status: 101, webSocket: client } as ResponseInit),
};
