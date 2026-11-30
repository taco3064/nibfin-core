// The webhook signature check (R4.54): `X-Hub-Signature-256` is `sha256=` and the hex
// HMAC-SHA256 of the raw body, keyed with the App's webhook secret. Also the
// constant-time comparison of that secret with the one GitHub holds for the App.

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

/** How the App's webhook secret compares with the Worker's; never either value. */
export type SecretComparison = "match" | "mismatch" | "absent" | "hidden";

/**
 * Compares the App's webhook secret as GitHub returned it with the Worker's. No value
 * (null, missing or empty) is `absent`, and a value of only `*` is `hidden`, in case
 * GitHub masks it. Otherwise the Worker's secret is signed with a fresh random HMAC
 * key and Web Crypto verifies the App's value against that signature, which takes
 * the same time wherever the two differ and whatever their lengths.
 */
export async function compareSecret(
  workerSecret: string,
  appSecret: unknown,
): Promise<SecretComparison> {
  if (typeof appSecret !== "string" || appSecret === "") {
    return "absent";
  }
  if (/^\*+$/.test(appSecret)) {
    return "hidden";
  }
  const key = await crypto.subtle.generateKey(
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
  const encode = (text: string) => new TextEncoder().encode(text);
  const signature = await crypto.subtle.sign("HMAC", key, encode(workerSecret));
  const same = await crypto.subtle.verify("HMAC", key, signature, encode(appSecret));
  return same ? "match" : "mismatch";
}
