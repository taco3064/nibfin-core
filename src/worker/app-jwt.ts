// The App's JWT, signed with the App private key (RS256). The key is used for signing
// only and no error text carries it or the JWT.
import type { Config } from "./config.ts";
import { WorkerError } from "./http.ts";

function base64url(bytes: Uint8Array): string {
  let text = "";
  for (const byte of bytes) {
    text += String.fromCharCode(byte);
  }
  return btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function derLength(length: number): number[] {
  if (length < 0x80) {
    return [length];
  }
  const bytes: number[] = [];
  for (let rest = length; rest > 0; rest = Math.floor(rest / 256)) {
    bytes.unshift(rest % 256);
  }
  return [0x80 | bytes.length, ...bytes];
}

function der(tag: number, content: Uint8Array): Uint8Array {
  return new Uint8Array([tag, ...derLength(content.length), ...content]);
}

/** AlgorithmIdentifier of rsaEncryption (1.2.840.113549.1.1.1) with NULL parameters. */
const rsaAlgorithm = [
  0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05,
  0x00,
];

/**
 * The PKCS#8 bytes of the App key. GitHub hands out PKCS#1 (`RSA PRIVATE KEY`), which
 * Web Crypto cannot import, so it is wrapped into a PKCS#8 PrivateKeyInfo; a PKCS#8
 * key is used as it is. Escaped `\n` line breaks are accepted.
 */
export function pkcs8Of(pem: string): Uint8Array<ArrayBuffer> {
  const text = pem.replace(/\\n/g, "\n");
  const match =
    /-----BEGIN (RSA )?PRIVATE KEY-----([A-Za-z0-9+/=\s]+)-----END \1?PRIVATE KEY-----/
      .exec(text);
  if (match === null) {
    throw new WorkerError(500, "APP_KEY_INVALID", "The App private key is not a PEM key");
  }
  const binary = atob(match[2].replace(/\s/g, ""));
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  if (match[1] === undefined) {
    return bytes;
  }
  const version = [0x02, 0x01, 0x00];
  const body = [...version, ...rsaAlgorithm, ...der(0x04, bytes)];
  return new Uint8Array(der(0x30, new Uint8Array(body)));
}

/**
 * A JWT of the App (RS256): issued 60 s in the past, expiring 9 minutes ahead (at
 * most 10 are allowed), with the client ID as issuer.
 */
export async function appJwt(config: Config, now: number): Promise<string> {
  let key: CryptoKey;
  try {
    key = await crypto.subtle.importKey(
      "pkcs8",
      pkcs8Of(config.privateKey),
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["sign"],
    );
  } catch (error) {
    if (error instanceof WorkerError) {
      throw error;
    }
    throw new WorkerError(500, "APP_KEY_INVALID", "The App private key cannot be used");
  }
  const seconds = Math.floor(now / 1000);
  const encode = (value: unknown) =>
    base64url(new TextEncoder().encode(JSON.stringify(value)));
  const unsigned = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({
    iat: seconds - 60,
    exp: seconds + 540,
    iss: config.clientId,
  })}`;
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    key,
    new TextEncoder().encode(unsigned),
  );
  return `${unsigned}.${base64url(new Uint8Array(signature))}`;
}
