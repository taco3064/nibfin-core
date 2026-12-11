// The Web Crypto operations of the MCP sign-in: random tokens, SHA-256 of them, keys
// derived from the grant key and AES-GCM boxes. A grant's GitHub tokens are encrypted
// under a random data key, and that key is stored only wrapped under a key derived from
// both the Worker's grant key and one live MCP token, so storage and the secret together
// still decrypt nothing without a token (Proposal R2.12).

const encoder = new TextEncoder();

export function base64url(bytes: Uint8Array): string {
  let text = "";
  for (const byte of bytes) {
    text += String.fromCharCode(byte);
  }
  return btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function unbase64url(text: string): Uint8Array<ArrayBuffer> {
  const plain = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(plain, (char) => char.charCodeAt(0));
}

export function randomText(bytes = 32): string {
  return base64url(crypto.getRandomValues(new Uint8Array(bytes)));
}

async function digest(text: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(text)));
}

/** The stored form of an MCP token or code. */
export async function sha256Hex(text: string): Promise<string> {
  return Array.from(await digest(text), (byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

/** The PKCE S256 challenge of a code verifier. */
export async function challengeOf(verifier: string): Promise<string> {
  return base64url(await digest(verifier));
}

function hmacKey(secret: string, usage: "sign" | "verify") {
  const algorithm = { name: "HMAC", hash: "SHA-256" };
  return crypto.subtle.importKey(
    "raw", encoder.encode(secret), algorithm, false, [usage]);
}

/** The HMAC-SHA256 of `text` under `secret`, also used to derive one key per purpose. */
export async function mac(secret: string, text: string): Promise<string> {
  const key = await hmacKey(secret, "sign");
  const signed = await crypto.subtle.sign("HMAC", key, encoder.encode(text));
  return base64url(new Uint8Array(signed));
}

/** Whether `signature` is `mac(secret, text)`, compared in constant time. */
export async function macMatches(
  secret: string,
  text: string,
  signature: string,
): Promise<boolean> {
  const key = await hmacKey(secret, "verify");
  try {
    const bytes = unbase64url(signature);
    return await crypto.subtle.verify("HMAC", key, bytes, encoder.encode(text));
  } catch {
    return false;
  }
}

function aesKey(secret: string, purpose: string, usage: "encrypt" | "decrypt") {
  return mac(secret, purpose).then((derived) => crypto.subtle.importKey(
    "raw", unbase64url(derived), "AES-GCM", false, [usage]));
}

/** `value` as an AES-GCM box that only `secret` and the same `purpose` open. */
export async function seal(
  secret: string,
  purpose: string,
  value: unknown,
): Promise<string> {
  const key = await aesKey(secret, purpose, "encrypt");
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plain = encoder.encode(JSON.stringify(value));
  const boxed = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, plain);
  return base64url(new Uint8Array([...iv, ...new Uint8Array(boxed)]));
}

/** What `seal` boxed; undefined for anything else, a changed box included. */
export async function open<T>(
  secret: string,
  purpose: string,
  box: string,
): Promise<T | undefined> {
  const key = await aesKey(secret, purpose, "decrypt");
  try {
    const bytes = unbase64url(box);
    const iv = bytes.slice(0, 12);
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv }, key, bytes.slice(12));
    return JSON.parse(new TextDecoder().decode(plain)) as T;
  } catch {
    return undefined;
  }
}
