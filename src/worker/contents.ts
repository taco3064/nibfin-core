// Reading the answer of GitHub's contents API for one path.

/** What a contents answer holds: a file's text, or why there is none to read. */
export type Contents = { text: string } | { problem: "not-file" | "too-large" };

/**
 * Reads a contents answer; undefined for one that is neither. A directory, a submodule
 * or a symlink GitHub does not follow is no regular file. A file too large to be
 * answered inline has the encoding `none`; an empty file does not.
 */
export function contentsOf(data: unknown): Contents | undefined {
  if (Array.isArray(data)) {
    return { problem: "not-file" };
  }
  const { type, encoding, content } =
    (typeof data === "object" && data !== null ? data : {}) as Record<string, unknown>;
  if (typeof type === "string" && type !== "file") {
    return { problem: "not-file" };
  }
  if (type === "file" && encoding === "none") {
    return { problem: "too-large" };
  }
  if (type === "file" && encoding === "base64" && typeof content === "string") {
    const bytes = Uint8Array.from(atob(content), (char) => char.charCodeAt(0));
    // A byte order mark is kept, so the file is judged as Core reads it.
    return { text: new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes) };
  }
  return undefined;
}
