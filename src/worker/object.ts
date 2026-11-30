// The Nibfin Worker's single Durable Object, `NibfinQueue`: every request and host
// message goes through it, so changes to the queue never interleave.
import { DurableObject, type HostSocket } from "cloudflare:workers";
import { keyOptional, readConfig, type WorkerEnv } from "./config.ts";
import { realDeps } from "./github.ts";
import { failure } from "./http.ts";
import { route } from "./routes.ts";
import { Service } from "./service.ts";
import { cloudflareSockets } from "./socket.ts";

export class NibfinQueue extends DurableObject<WorkerEnv> {
  /** The service for a request to `path`; host messages read the strict settings. */
  private service(path = ""): Service {
    const config = readConfig(this.env, keyOptional(path));
    return new Service(this.ctx, config, realDeps, cloudflareSockets);
  }

  async fetch(request: Request): Promise<Response> {
    try {
      const { pathname } = new URL(request.url);
      return await route(this.service(pathname), request);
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

  /** A closed socket frees nothing: its started jobs wait for the host (R4.23). */
  webSocketClose(socket: HostSocket): void {
    try {
      socket.close(1000, "closed");
    } catch {
      // The socket is already fully closed.
    }
  }

  webSocketError(socket: HostSocket): void {
    this.webSocketClose(socket);
  }
}
