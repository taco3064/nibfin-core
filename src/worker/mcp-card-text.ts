// The fixed text of the in-chat cards, translated by the user's Claude (Proposal R14.35).
// The published view file embeds its string table (key to English text) in its `<head>`;
// `tools/list` lists it once in one card tool's description, and each card tool takes an
// optional `labels` argument holding the translation. The Worker never reads, returns,
// logs or stores `labels`: the view renders it and falls back to English for bad values.
import { attributeOf, headOf } from "./html-head.ts";
import { org } from "./mcp-tools.ts";

/** The most characters of the table's JSON text that are parsed. */
const maxStringsChars = 64 * 1024;
/** The most entries a table may hold; one more gives no list. */
const maxStrings = 1000;
/**
 * The most characters of one text. The longest known entry is the `resume` command's
 * long help text (about 750 characters, with line breaks); this is about five times that.
 */
const maxStringChars = 4000;
const keyShape = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
// Every control character except tab, line feed and carriage return.
const forbidden = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;

/** The tool whose description carries the list; the other card tools point to it. */
const listing = "view_person";

/**
 * The card's string table the file's `<head>` embeds as
 * `<script type="application/json" id="nibfin-mcp-app-strings">`; undefined when there is
 * none or any part of it is outside the bounds, so a half table is never listed.
 */
export function cardStringsOf(html: string): Record<string, string> | undefined {
  const head = headOf(html);
  for (const start of head.matchAll(/<script\b[^>]*>/gi)) {
    if (attributeOf(start[0], "id") !== "nibfin-mcp-app-strings") continue;
    if (attributeOf(start[0], "type")?.toLowerCase() !== "application/json") {
      return undefined;
    }
    // matchAll matches always carry an index, so no fallback is needed.
    const from = start.index + start[0].length;
    const end = /<\/script\s*>/i.exec(head.slice(from));
    if (end === null || end.index > maxStringsChars) return undefined;
    let table: unknown;
    try {
      table = JSON.parse(head.slice(from, from + end.index));
    } catch {
      return undefined;
    }
    if (typeof table !== "object" || table === null || Array.isArray(table)) {
      return undefined;
    }
    const entries = Object.entries(table);
    if (entries.length > maxStrings) return undefined;
    for (const [key, value] of entries) {
      if (
        !keyShape.test(key) || typeof value !== "string" || value === "" ||
        value.length > maxStringChars || forbidden.test(value)
      ) {
        return undefined;
      }
    }
    return Object.fromEntries(entries);
  }
  return undefined;
}

/**
 * The `labels` argument of the card tools. It has no `type`, so any value is accepted
 * and the card falls back to English for a bad one.
 */
export const labels: typeof org = {
  description: "Optional. The card's fixed text in the language the user writes in: " +
    "an object from the card's string keys to their translations. Use only the keys " +
    "a card tool's description lists, and leave it out when that language is English " +
    "or when no list is given. Never translate data such as Issue titles, " +
    "repository names, users or comments.",
  anyOf: [{ type: "object", additionalProperties: { type: "string" } }],
};

/** The definition with the card text note added, while the view has a string table. */
export function withCardText<T extends { name: string; description: string }>(
  definition: T,
  strings: Record<string, string> | undefined,
): T {
  if (strings === undefined) return definition;
  const note = definition.name === listing
    ? " This tool opens a card. To show the card's fixed text in the user's " +
      "language, pass `labels`: an object from each key below to its translation " +
      "into the language the user writes in. Leave `labels` out when that language " +
      "is English. Translate only these texts and keep every `{…}` placeholder as " +
      "it is. Never translate data such as Issue titles, repository names, users " +
      "or comments. `view_repo`, `view_hosts` and `view_delivered` take the same " +
      `\`labels\`. The card's keys and English text: ${JSON.stringify(strings)}`
    : " This tool opens a card. To show its fixed text in the user's language, " +
      `pass \`labels\` with the keys and rules in \`${listing}\`'s description; ` +
      "leave it out when the user writes in English.";
  return { ...definition, description: definition.description + note };
}
