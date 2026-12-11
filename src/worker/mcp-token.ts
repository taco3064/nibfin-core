// The text of an MCP access token, refresh token and authorization code:
// `<kind>.<GitHub user id>.<grant id>.<256 random bits>`. The ids are in clear so that
// the entry can reach the user's object; only the SHA-256 of a whole token is stored.
import { randomText } from "./mcp-crypto.ts";

export type TokenKind = "nbf_code" | "nbf_access" | "nbf_refresh";

const pattern =
  /^(nbf_code|nbf_access|nbf_refresh)\.([1-9]\d{0,15})\.([\w-]{22})\.[\w-]{43}$/;

export function newToken(kind: TokenKind, userId: number, grantId: string): string {
  return `${kind}.${userId}.${grantId}.${randomText()}`;
}

export function newGrantId(): string {
  return randomText(16);
}

/** What a token of the Worker names; undefined for any other text. */
export function parseToken(
  text: string,
): { kind: TokenKind; userId: number; grantId: string } | undefined {
  const match = pattern.exec(text);
  return match === null
    ? undefined
    : { kind: match[1] as TokenKind, userId: Number(match[2]), grantId: match[3] };
}
