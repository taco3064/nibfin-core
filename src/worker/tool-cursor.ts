// The cursors the MCP tools hand to the client for an answer it may go on from:
// base64url JSON with a version. The client carries it; the Worker keeps nothing.
const maxCursor = 1024;
/** A GraphQL connection cursor. */
const afterPattern = /^[A-Za-z0-9+/=_-]{1,256}$/;

export const cursorOf = (data: object) =>
  btoa(JSON.stringify({ v: 1, ...data }))
    .replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");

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
      data = JSON.parse(atob(value.replaceAll("-", "+").replaceAll("_", "/")));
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
