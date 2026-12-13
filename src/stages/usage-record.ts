// The hidden record of an Issue's token-usage comment (Proposal R6.36): the last line of
// the comment Core writes (`usage.ts`), base64url JSON with one entry per job and role.
// The Worker reads the same record for its usage tools (R14.25), so this module imports
// nothing at run time that needs Node or a GitHub client.
import { modelPattern } from "../agent/model-pattern.ts";
import { isRecord } from "../agent/json.ts";
import { type TokenCounts, tokenColumns } from "../agent/token-counts.ts";
import { isStage, type Stage } from "../worker/queue.ts";

export const usageCommentKey = "usage";

/** The runs of one role in one job. */
export interface Entry {
  job: string;
  stage: Stage;
  role: string;
  runs: number;
  total: TokenCounts;
  /** Runs other than the role's first of its stage on the Issue, and their counts. */
  retries: number;
  retry: TokenCounts;
  used: Array<{ provider: string; model: string }>;
  partial: boolean;
  /** The counted runs, `<session>:<turn>`; each is counted once. */
  keys: string[];
}

/** The order in which stages are listed. */
export const stageOrder: readonly Stage[] = [
  "scope", "shape", "deliver", "review", "repair",
];

const jobPattern = /^[A-Za-z0-9-]{1,64}$/;
const namePattern = /^[a-z][a-z0-9-]{0,63}$/;
const keyPattern = /^[A-Za-z0-9._-]{1,128}:[1-9]$/;
const recordPattern = /\n<!-- usage-data:([A-Za-z0-9_-]+) -->$/;

const matches = (pattern: RegExp, value: unknown): value is string =>
  typeof value === "string" && pattern.test(value);

const isCount = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0;

function isCounts(value: unknown): value is TokenCounts {
  return (
    isRecord(value) &&
    tokenColumns.every((column) => value[column] === undefined || isCount(value[column]))
  );
}

function isUse(value: unknown): boolean {
  return (
    isRecord(value) &&
    matches(namePattern, value.provider) &&
    matches(modelPattern, value.model)
  );
}

function isEntry(value: unknown): value is Entry {
  return (
    isRecord(value) &&
    matches(jobPattern, value.job) &&
    isStage(value.stage) &&
    matches(namePattern, value.role) &&
    isCount(value.runs) &&
    isCount(value.retries) &&
    isCounts(value.total) &&
    isCounts(value.retry) &&
    Array.isArray(value.used) &&
    value.used.every(isUse) &&
    typeof value.partial === "boolean" &&
    Array.isArray(value.keys) &&
    value.keys.every((key) => matches(keyPattern, key))
  );
}

/** The UTF-8 text of base64url `encoded`; the Worker has no `Buffer`. */
function decoded(encoded: string): string {
  // A lone last character holds no whole byte, and `atob` would refuse it.
  const whole = encoded.length % 4 === 1 ? encoded.slice(0, -1) : encoded;
  const bytes = atob(whole.replaceAll("-", "+").replaceAll("_", "/"));
  // ASCII, as every record Core writes is, needs no decoding, which saves CPU time.
  if (/^[\x00-\x7f]*$/.test(bytes)) {
    return bytes;
  }
  const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
  return decoder.decode(Uint8Array.from(bytes, (byte) => byte.charCodeAt(0)));
}

/** The hidden record of a usage comment; `undefined` when it cannot be read. */
export function parseUsageRecord(body: string): Entry[] | undefined {
  const encoded = recordPattern.exec(body.replaceAll("\r\n", "\n").trimEnd())?.[1];
  if (encoded === undefined) {
    return undefined;
  }
  try {
    const value: unknown = JSON.parse(decoded(encoded));
    return Array.isArray(value) && value.every(isEntry) ? value : undefined;
  } catch {
    return undefined;
  }
}
