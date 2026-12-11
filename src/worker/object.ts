// The Nibfin Worker's Durable Object, `NibfinQueue`, one for each App installation:
// every request and host message of the installation goes through it, so changes to
// its queue never interleave and it holds no other installation's data. One more
// object of the class, named `usage`, holds the daily usage counts (`usage-store.ts`),
// and one named `mcp-user:<GitHub user id>` each user's MCP grants (`mcp-grants.ts`).
// An installation's object also runs `init` of its repositories (`init.ts`).
import {
  DurableObject,
  type DurableObjectState,
  type HostSocket,
} from "cloudflare:workers";
import { aliveMessage } from "./alive.ts";
import { readConfig, type WorkerEnv } from "./config.ts";
import { realDeps } from "./github.ts";
import { failure } from "./http.ts";
import { OwnerAccount } from "./live.ts";
import { Grants } from "./mcp-grants.ts";
import { type InstallationState, installationState } from "./removal.ts";
import { installationPath, isInitPath, route } from "./routes.ts";
import { Service } from "./service.ts";
import { autoResponsePair, cloudflareSockets } from "./socket.ts";
import { usageObject, usageRoute } from "./usage-store.ts";
import { Usage } from "./usage.ts";

export class NibfinQueue extends DurableObject<WorkerEnv> {
  private readonly state: InstallationState;
  private readonly owner = new OwnerAccount();
  private readonly usage = new Usage((installation, day, count) => {
    const body = JSON.stringify({ installation, day, count });
    const url = "https://worker.internal/usage/days";
    return usageObject(this.env.QUEUE)
      .fetch(new Request(url, { method: "POST", body }));
  });

  private readonly grants: Grants;

  /** Lets Cloudflare answer the hosts' signs of life, so they never wake the object. */
  constructor(ctx: DurableObjectState, env: WorkerEnv) {
    super(ctx, env);
    this.state = installationState(ctx);
    this.grants = new Grants(ctx.storage, env, realDeps);
    ctx.setWebSocketAutoResponse(autoResponsePair(aliveMessage, aliveMessage));
  }

  private service(): Service {
    const config = readConfig(this.env);
    const { state, owner, usage } = this;
    return new Service(state, config, realDeps, cloudflareSockets, owner, usage);
  }

  /**
   * Every request of an installation also counts, in the background, the usage of its
   * days that ended, except an `init` request: it counts its subrequests against
   * Cloudflare's limit, and that run makes one more for each unsettled day, however
   * many. The installation's next other request counts them.
   */
  async fetch(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);
    const answer = await this.answer(pathname, request);
    const target = installationPath(pathname);
    if (target !== undefined && !isInitPath(target.path)) {
      const { storage } = this.state;
      this.state.waitUntil(
        this.usage.later(storage, target.installation, realDeps.now()));
    }
    return answer;
  }

  private async answer(pathname: string, request: Request): Promise<Response> {
    try {
      if (pathname.startsWith("/usage/")) {
        return await usageRoute(this.ctx.storage, request, realDeps.now());
      }
      if (pathname.startsWith("/mcp/")) {
        return await this.grants.route(request);
      }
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
