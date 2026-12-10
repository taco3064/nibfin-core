// The Nibfin Worker's Durable Object, `NibfinQueue`, one for each App installation:
// every request and host message of the installation goes through it, so changes to
// its queue never interleave and it holds no other installation's data.
import {
  DurableObject,
  type DurableObjectState,
  type HostSocket,
} from "cloudflare:workers";
import { aliveMessage } from "./alive.ts";
import { readConfig, type WorkerEnv } from "./config.ts";
import { realDeps } from "./github.ts";
import { failure } from "./http.ts";
import { route } from "./routes.ts";
import { Service } from "./service.ts";
import { autoResponsePair, cloudflareSockets } from "./socket.ts";

export class NibfinQueue extends DurableObject<WorkerEnv> {
  /** Lets Cloudflare answer the hosts' signs of life, so they never wake the object. */
  constructor(ctx: DurableObjectState, env: WorkerEnv) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(autoResponsePair(aliveMessage, aliveMessage));
  }

  private service(): Service {
    const config = readConfig(this.env);
    return new Service(this.ctx, config, realDeps, cloudflareSockets);
  }

  async fetch(request: Request): Promise<Response> {
    try {
      return await route(this.service(), request);
    } catch (error) {
      return failure(error);
    }
  }

  async webSocketMessage(socket: HostSocket, message: string | ArrayBuffer) {
    try {
      await this.service().message(socket, message);
    } catch (error) {
      failure(error);
    }
  }

  /**
   * A closed socket frees nothing at once: its started jobs wait for the host until it
   * has been offline past the limit (R4.23). Only the offline time is recorded here.
   */
  async webSocketClose(socket: HostSocket) {
    try {
      await this.service().closed(socket);
    } catch (error) {
      // The next handled event finds the host offline; the close must still complete.
      failure(error);
    }
    try {
      socket.close(1000, "closed");
    } catch {
      // The socket is already fully closed.
    }
  }

  async webSocketError(socket: HostSocket) {
    await this.webSocketClose(socket);
  }
}
