// The Durable Object state of one installation, which can be emptied when the App is
// removed from the account (R2.14). A request that was waiting for GitHub meanwhile
// would otherwise write a row back afterwards, so from the removal on this instance
// refuses every write. The flag is kept in memory only: a stored mark would itself be
// data of the removed installation, and every request still in flight runs on this
// same instance.
import type { DurableObjectState, DurableObjectStorage } from "cloudflare:workers";
import { WorkerError } from "./http.ts";
import { cachedStorage } from "./storage-cache.ts";

export interface InstallationState extends DurableObjectState {
  /** Deletes every stored row, and refuses every later write of this instance. */
  remove(): Promise<void>;
}

export function installationState(ctx: DurableObjectState): InstallationState {
  const storage = cachedStorage(ctx.storage);
  let removed = false;
  const guarded: DurableObjectStorage = {
    get: <T>(key: string) => storage.get<T>(key),
    list: <T>(options: Parameters<DurableObjectStorage["list"]>[0]) =>
      storage.list<T>(options),
    delete: (key) => storage.delete(key),
    deleteAll: () => storage.deleteAll(),
    put: (key, value) => {
      if (removed) {
        const message = "The App has no such installation";
        return Promise.reject(new WorkerError(404, "INSTALLATION_UNKNOWN", message));
      }
      return storage.put(key, value);
    },
  };
  return {
    storage: guarded,
    waitUntil: (promise) => ctx.waitUntil(promise),
    acceptWebSocket: (socket, tags) => ctx.acceptWebSocket(socket, tags),
    getWebSockets: (tag) => ctx.getWebSockets(tag),
    setWebSocketAutoResponse: (pair) => ctx.setWebSocketAutoResponse(pair),
    getWebSocketAutoResponseTimestamp: (socket) =>
      ctx.getWebSocketAutoResponseTimestamp(socket),
    remove: () => {
      removed = true;
      return storage.deleteAll();
    },
  };
}
