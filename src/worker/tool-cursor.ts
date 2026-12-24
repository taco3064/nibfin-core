// The cursors the MCP tools hand to the client for an answer it may go on from:
// base64url UTF-8 JSON with a version. The client carries it; the Worker keeps nothing.
const maxCursor = 1024;
/** A GraphQL connection cursor. */
const afterPattern = /^[A-Za-z0-9+/=_-]{1,256}$/;

/** `btoa` takes one byte a character, so the text is turned into its UTF-8 bytes. */
export function cursorOf(data: object): string {
  const bytes = new TextEncoder().encode(JSON.stringify({ v: 1, ...data }));
  return btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(""))
    .replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

/** The JSON of base64url `value`; it throws on bytes that are not UTF-8. */
function decoded(value: string): unknown {
  const bytes = atob(value.replaceAll("-", "+").replaceAll("_", "/"));
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  return JSON.parse(
    decoder.decode(Uint8Array.from(bytes, (byte) => byte.charCodeAt(0))));
}

/**
 * The fields of the cursor `value`; `undefined` when it is none of this version or has
 * more than `max` characters.
 */
export function cursorFields(
  value: string,
  max = maxCursor,
): Record<string, unknown> | undefined {
  let data: unknown;
  try {
    if (value.length <= max && /^[A-Za-z0-9_-]+$/.test(value)) {
      data = decoded(value);
    }
  } catch {
    return undefined;
  }
  return typeof data === "object" && data !== null && "v" in data && data.v === 1
    ? data
    : undefined;
}

/** Whether `value` is a GraphQL cursor, or the `null` of a connection's start. */
export const isAfter = (value: unknown): value is string | null =>
  value === null || (typeof value === "string" && afterPattern.test(value));

export const isTime = (value: unknown): value is string =>
  typeof value === "string" && value.length <= 64 && !Number.isNaN(Date.parse(value));
