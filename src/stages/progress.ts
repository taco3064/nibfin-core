import { type ActingClient, shareReadCache } from "../github/index.ts";

/**
 * Whether a stage run made progress (#674): it wrote to GitHub through its client
 * (any request other than a GET or a GraphQL query: comment, label, PR, merge,
 * close), pushed, or found a PR head other than the one it started with. The stage
 * records pushes and moved heads with `mark`.
 */
export interface Progress {
  /** The stage's client; its writes count as progress. */
  readonly client: ActingClient;
  readonly progressed: boolean;
  mark(): void;
}

type Request = ActingClient["request"];

/**
 * A progress-tracking client also carries the client it wraps, for a write that must
 * not count as progress.
 */
type Tracked = ActingClient & { readonly untracked?: ActingClient };

/** `client` without progress tracking. */
export function untracked(client: ActingClient): ActingClient {
  return (client as Tracked).untracked ?? client;
}

/** True for a request that changes GitHub; Nibfin's GraphQL calls only read. */
export function isWriteRoute(route: unknown): boolean {
  const text =
    typeof route === "string"
      ? route
      : `${(route as { method?: string }).method ?? "GET"} `;
  return !text.startsWith("GET ") && !text.startsWith("POST /graphql");
}

/**
 * Wraps `client` so that its writes mark progress. The wrapper keeps the client's
 * `ownAuthors` and `cd`, so a stage under the Worker route still recognises the App
 * owner's comments and reads CD without Nibfin's push workflow.
 */
export function trackProgress(client: ActingClient): Progress {
  let progressed = false;
  const request = Object.assign((route: unknown, parameters?: unknown) => {
    if (isWriteRoute(route)) {
      progressed = true;
    }
    return (client.request as (route: unknown, parameters?: unknown) => unknown)(
      route,
      parameters,
    );
  }, client.request) as Request;
  return {
    client: shareReadCache(
      {
        actor: client.actor,
        untracked: client,
        paginate: client.paginate,
        request,
        ...(client.ownAuthors === undefined ? {} : { ownAuthors: client.ownAuthors }),
        ...(client.cd === undefined ? {} : { cd: client.cd }),
      },
      client,
    ),
    get progressed() {
      return progressed;
    },
    mark() {
      progressed = true;
    },
  };
}
