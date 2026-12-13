// The FNV-1a hash that makes the short marks of page cursors. It is not a secret and
// proves nothing; a cursor only needs it to tell one choice or record from another.

/** The 32 bit FNV-1a hash of `text`, over its code points, in hexadecimal. */
export function fnv1a(text: string): string {
  let hash = 0x811c9dc5;
  for (const char of text) {
    hash = Math.imul(hash ^ char.codePointAt(0)!, 0x01000193);
  }
  return (hash >>> 0).toString(16);
}
