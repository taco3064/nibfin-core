// The four token counts of an agent run and how two of them add up. It imports nothing,
// so the Worker bundles it to read the usage records Core writes.

/** The four token counts; `undefined` is a count the provider does not report. */
export interface TokenCounts {
  uncachedInput?: number;
  cacheRead?: number;
  cacheWrite?: number;
  output?: number;
}

export const tokenColumns = [
  "uncachedInput",
  "cacheRead",
  "cacheWrite",
  "output",
] as const;

/** Adds two counts; a column is absent only when neither reports it. */
export function addCounts(a: TokenCounts, b: TokenCounts): TokenCounts {
  const sum: TokenCounts = {};
  for (const column of tokenColumns) {
    if (a[column] !== undefined || b[column] !== undefined) {
      sum[column] = (a[column] ?? 0) + (b[column] ?? 0);
    }
  }
  return sum;
}
