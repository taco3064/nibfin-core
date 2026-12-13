// Nibfin hides machine data in HTML comments, such as the base64 block of a usage
// comment. No reader of an Issue's text uses it, so it is left out of what is answered.
// Short comments stay: they name the kind of a comment, a verified commit or a gate run.

/** The most characters of an HTML comment that is kept as written. */
const keptLength = 200;

/**
 * `text` with each HTML comment over 200 characters replaced by a note of its length.
 * A `<!--` that is never closed is no comment and stays. One forward scan, so that a
 * text of many openers costs no more than its length.
 */
export function withoutHiddenData(text: string): string {
  let shown = "";
  let copied = 0;
  let from = 0;
  for (;;) {
    const start = text.indexOf("<!--", from);
    const close = start === -1 ? -1 : text.indexOf("-->", start + 4);
    if (close === -1) {
      return shown + text.slice(copied);
    }
    from = close + 3;
    const length = from - start;
    if (length > keptLength) {
      shown += `${text.slice(copied, start)}<!-- removed: ${length} characters -->`;
      copied = from;
    }
  }
}
