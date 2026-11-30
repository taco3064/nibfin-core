// The webhook signature check (R4.54): `X-Hub-Signature-256` is `sha256=` and the hex
// HMAC-SHA256 of the raw body, keyed with the App's webhook secret.

const signaturePattern = /^sha256=([0-9a-f]{64})$/;

function hexBytes(hex: string): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(hex.length / 2);
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  }
  return bytes;
}

/**
 * Whether `header` signs `body` with `secret`, checked over the raw bytes before any
 * parsing. Web Crypto's HMAC verify compares in constant time. A missing or malformed
 * header is false.
 */
export async function verifySignature(
  secret: string,
  body: ArrayBuffer,
  header: string | null,
): Promise<boolean> {
  const match = signaturePattern.exec(header ?? "");
  if (match === null) {
    return false;
  }
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  return crypto.subtle.verify("HMAC", key, hexBytes(match[1]), body);
}
