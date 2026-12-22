// Small readers for the `<head>` of the published in-chat view file, shared by the
// contract check and the card's string table.

/** The file's `<head>` element, or an empty string when it has none. */
export const headOf = (html: string): string =>
  /<head[\s>][\s\S]*?<\/head\s*>/i.exec(html)?.[0] ?? "";

/** The value of attribute `name` in one start tag, in any quote style. */
export function attributeOf(tag: string, name: string): string | undefined {
  const found = new RegExp(
    `\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`,
    "i",
  ).exec(tag);
  return found?.[1] ?? found?.[2] ?? found?.[3];
}
