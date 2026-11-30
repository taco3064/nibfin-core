// The GitHub token Core's client and Git remote calls use. Under the Actions route it
// is the fixed `NIBFIN_GITHUB_TOKEN`. Under the Worker route it is the job's
// installation token, which expires within an hour (Proposal R4.33): Core renews it
// through the job socket when less than ten minutes remain, on demand before a GitHub
// request or a Git remote command, never on a timer (R1.15).
import type { Actor } from "../github/index.ts";
import { redactToken } from "./git.ts";
import { HostSocketError, type HostPost, postHost, refusalOf } from "./host-socket.ts";

/** The token to use now, and the masking of every token value Core has held. */
export interface TokenSource {
  current(): Promise<string>;
  redact(text: string): string;
}

/** The fixed token of the Actions route. */
export function fixedToken(token: string): TokenSource {
  return {
    current: () => Promise.resolve(token),
    redact: (text) => redactToken(text, token),
  };
}

/** How long before its expiry an installation token is renewed. */
export const renewMargin = 10 * 60 * 1000;

interface Minted {
  token: string;
  expiresAt: number;
  bot: Actor;
}

const loginPattern = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\[bot\]$/;

function invalidAnswer(): HostSocketError {
  return new HostSocketError(
    "HOST_SOCKET_ANSWER_INVALID",
    "The job socket's POST /token answer is not {token, expires_at, bot: {login, id}}",
  );
}

/** The fields of a JSON object; none for anything else. */
function fieldsOf(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : {};
}

/** The `POST /token` answer `{token, expires_at, bot: {login, id}}`, checked. */
function mintedOf(body: unknown): Minted {
  const { token, expires_at: expires, bot } = fieldsOf(body);
  const { login, id } = fieldsOf(bot);
  const expiresAt = typeof expires === "string" ? Date.parse(expires) : Number.NaN;
  if (typeof token !== "string" || token.length === 0 || /\s/.test(token) ||
    Number.isNaN(expiresAt) || typeof login !== "string" || !loginPattern.test(login) ||
    typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) {
    throw invalidAnswer();
  }
  return { token, expiresAt, bot: { id, login } };
}

export interface JobTokenDeps {
  post: HostPost;
  now: () => number;
}

const defaultDeps: JobTokenDeps = { post: postHost, now: Date.now };

/** The Worker-route token source and the App bot the token answer named (R4.60). */
export interface JobToken {
  tokens: TokenSource;
  bot: Actor;
}

/**
 * Asks the job socket for the job's token once, then renews it on demand: `current()`
 * asks again when less than `renewMargin` remains (concurrent callers share one
 * request). `redact` masks `envToken` and every token received. A refused or failed
 * call keeps the host's or the Worker's code.
 */
export async function openJobToken(
  socket: string,
  envToken: string,
  deps: Partial<JobTokenDeps> = {},
): Promise<JobToken> {
  const { post, now } = { ...defaultDeps, ...deps };
  const held = new Set<string>([envToken]);
  const mint = async (): Promise<Minted> => {
    const answer = await post(socket, "/token");
    if (answer.status !== 200) {
      throw refusalOf("/token", answer);
    }
    const minted = mintedOf(answer.body);
    held.add(minted.token);
    return minted;
  };
  let latest = await mint();
  let renewing: Promise<Minted> | undefined;
  const current = async () => {
    if (latest.expiresAt - now() < renewMargin) {
      renewing ??= mint().finally(() => {
        renewing = undefined;
      });
      latest = await renewing;
    }
    return latest.token;
  };
  const redact = (text: string) =>
    [...held].reduce((masked, token) => redactToken(masked, token), text);
  return { tokens: { current, redact }, bot: latest.bot };
}

/** The context's token source: its renewing one, or its fixed `token`. */
export function tokenSourceOf(
  context: { token: string; tokens?: TokenSource },
): TokenSource {
  return context.tokens ?? fixedToken(context.token);
}
