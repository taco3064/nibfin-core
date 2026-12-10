// How the checks of `.nibfin/settings.json` report what is wrong: every problem is one
// `<JSON path>: <message>` line, collected so the file's mistakes are listed together.
import { isRecord } from "../agent/json.ts";

export type Problems = string[];

/** Settings that were removed from the product and now make the file invalid. */
const removedKeys = new Set(["allowedDomains", "writerBackend"]);

export function childPath(path: string, key: string): string {
  return /^[A-Za-z_$][\w$]*$/.test(key)
    ? `${path}.${key}`
    : `${path}[${JSON.stringify(key)}]`;
}

export function describe(value: unknown): string {
  if (Array.isArray(value)) {
    return "an array";
  }
  return value === null ? "null" : `a ${typeof value}`;
}

export function objectAt(value: unknown, path: string, problems: Problems) {
  if (isRecord(value)) {
    return value;
  }
  problems.push(`${path}: expected an object, got ${describe(value)}`);
  return undefined;
}

export function checkKeys(
  object: Record<string, unknown>,
  path: string,
  allowed: readonly string[],
  problems: Problems,
): void {
  for (const key of Object.keys(object)) {
    if (!allowed.includes(key)) {
      const note = path === "$" && removedKeys.has(key) ? " (removed from Nibfin)" : "";
      problems.push(`${childPath(path, key)}: unknown key${note}`);
    }
  }
}
