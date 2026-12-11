// Who an MCP client is. A client registered dynamically (RFC 7591) gets a `client_id`
// that holds its metadata, signed under the grant key, so nothing is stored for it. A
// `client_id` that is an `https` URL is a Client ID Metadata Document, read when the
// client asks to be authorized. Every client is public: PKCE binds its code.
import { base64url, mac, macMatches } from "./mcp-crypto.ts";
import type { GitHubDeps } from "./github.ts";
import { WorkerError } from "./http.ts";

export interface Client {
  id: string;
  name: string;
  redirectUris: string[];
}

const registeredPrefix = "nbf_client.";
const maxRedirects = 10;
const maxNameLength = 100;
/** The most of a registration or a metadata document that is read. */
const maxClientBytes = 8 * 1024;
const documentTimeoutMs = 5000;
const loopbacks = ["localhost", "127.0.0.1", "[::1]"];

export function isLoopback(uri: URL): boolean {
  return uri.protocol === "http:" && loopbacks.includes(uri.hostname);
}

/** An `https` redirect, or an `http` one on this machine, without a fragment. */
function allowedRedirect(value: unknown): value is string {
  if (typeof value !== "string" || value.includes("#")) {
    return false;
  }
  const uri = URL.parse(value);
  return uri !== null && (uri.protocol === "https:" || isLoopback(uri));
}

/**
 * Whether `asked` is one of the client's redirects. They match exactly, except that a
 * loopback redirect matches on any port, as a native client listens on whichever port
 * is free (RFC 8252 section 7.3); Claude Code's metadata document names none.
 */
export function redirectAllowed(client: Client, asked: string): boolean {
  if (!allowedRedirect(asked)) {
    return false;
  }
  const withoutPort = (value: string) => {
    const uri = new URL(value);
    if (isLoopback(uri)) {
      uri.port = "";
    }
    return uri.href;
  };
  return client.redirectUris.some((listed) =>
    listed === asked ||
    (isLoopback(new URL(asked)) && withoutPort(listed) === withoutPort(asked)));
}

const record = (value: unknown) =>
  (typeof value === "object" && value !== null ? value : {}) as Record<string, unknown>;

/** The name and redirects of client metadata, or undefined when it has no valid ones. */
function metadata(value: unknown): Omit<Client, "id"> | undefined {
  const { client_name: name, redirect_uris: uris } = record(value);
  if (
    !Array.isArray(uris) ||
    uris.length === 0 ||
    uris.length > maxRedirects ||
    !uris.every(allowedRedirect)
  ) {
    return undefined;
  }
  return {
    name: typeof name === "string" ? name.slice(0, maxNameLength) : "",
    redirectUris: uris,
  };
}

/** The client registration answer for the JSON text of a registration request. */
export async function register(secret: string, text: string): Promise<object> {
  const invalid = (code: string, message: string) => new WorkerError(400, code, message);
  let body: unknown;
  try {
    body = text.length > maxClientBytes ? undefined : JSON.parse(text);
  } catch {
    body = undefined;
  }
  if (typeof body !== "object" || body === null) {
    const message = "The body is not small JSON client metadata";
    throw invalid("invalid_client_metadata", message);
  }
  const method = record(body).token_endpoint_auth_method;
  if (method !== undefined && method !== "none") {
    const message = "Only public clients (token_endpoint_auth_method none) register";
    throw invalid("invalid_client_metadata", message);
  }
  const found = metadata(body);
  if (found === undefined) {
    const message = "redirect_uris must be https or loopback http URLs";
    throw invalid("invalid_redirect_uri", message);
  }
  const claims = { client_name: found.name, redirect_uris: found.redirectUris };
  const payload = base64url(new TextEncoder().encode(JSON.stringify(claims)));
  const signature = await mac(secret, `client:${payload}`);
  return {
    client_id: `${registeredPrefix}${payload}.${signature}`,
    ...claims,
    token_endpoint_auth_method: "none",
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
  };
}

async function registered(secret: string, id: string): Promise<Client | undefined> {
  const [payload, signature] = id.slice(registeredPrefix.length).split(".");
  if (!await macMatches(secret, `client:${payload}`, signature ?? "")) {
    return undefined;
  }
  const bytes = Uint8Array.from(
    atob(payload.replace(/-/g, "+").replace(/_/g, "/")), (char) => char.charCodeAt(0));
  return { id, ...metadata(JSON.parse(new TextDecoder().decode(bytes)))! };
}

/** The body as text, or undefined as soon as it is longer than a client's may be. */
async function smallText(response: Response): Promise<string | undefined> {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      return text + decoder.decode();
    }
    size += value.length;
    if (size > maxClientBytes) {
      await reader.cancel();
      return undefined;
    }
    text += decoder.decode(value, { stream: true });
  }
}

/** The client of the metadata document at `id`, which must name itself. */
async function documented(deps: GitHubDeps, id: string): Promise<Client | undefined> {
  const url = URL.parse(id);
  if (
    url === null ||
    url.protocol !== "https:" ||
    url.pathname === "/" ||
    url.username !== "" ||
    url.password !== "" ||
    url.hash !== ""
  ) {
    return undefined;
  }
  let value: unknown;
  try {
    const response = await deps.fetch(id, {
      headers: { accept: "application/json", "user-agent": "nibfin-worker" },
      redirect: "manual",
      signal: AbortSignal.timeout(documentTimeoutMs),
    });
    const text = response.status === 200 ? await smallText(response) : undefined;
    value = JSON.parse(text ?? "null");
  } catch {
    return undefined;
  }
  const found = metadata(value);
  const { client_id: named, client_name: name } = record(value);
  return found === undefined || named !== id || typeof name !== "string"
    ? undefined
    : { id, ...found };
}

/** The client `id` names, or undefined when it is none the Worker accepts. */
export function clientOf(
  deps: GitHubDeps,
  secret: string,
  id: string,
): Promise<Client | undefined> {
  return id.startsWith(registeredPrefix)
    ? registered(secret, id)
    : documented(deps, id);
}
