// `POST /installations/{id}/projects/{project id}/import`: imports the markdown in the
// body into an empty project as its first version, keeping every id (Proposal R14.12).
// With `?check=1` it only answers what the import would write. A large file is sent
// first in parts to `PUT .../import/parts/{n}?of=<N>`; `?staged=<sha256>` then imports
// the file the parts make, without a body.
import { WorkerError } from "../http.ts";
import { importStaged, stagePart } from "./import-parts.ts";
import {
  checkImport,
  importMarkdown,
  invalid,
  type ProposalContext,
  storedMarkdown,
  tooLarge,
  type Version,
} from "./index.ts";
import { limits } from "./model.ts";
import { readProject } from "./store.ts";

/**
 * The body as text, read no further than past `limit` bytes. A longer body and one
 * that is not UTF-8 are thrown as `refused` makes them.
 */
async function readText(
  request: Request,
  limit: number,
  refused: (reason: string) => WorkerError,
): Promise<string> {
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  for await (const chunk of request.body ?? []) {
    size += chunk.byteLength;
    if (size > limit) {
      throw refused(tooLarge);
    }
    chunks.push(chunk);
  }
  // A byte order mark is kept, so that the parser refuses it instead of losing it.
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  try {
    return decoder.decode(await new Blob(chunks).arrayBuffer());
  } catch {
    throw refused("the file is not UTF-8");
  }
}

/** Runs an import, naming a version conflict for what it means here. */
async function intoEmpty<T>(
  context: ProposalContext,
  id: string,
  work: () => Promise<T>,
): Promise<T> {
  try {
    return await work();
  } catch (error) {
    // The base is always 0 here, so a conflict says that the project has a version.
    if (error instanceof WorkerError && error.code === "PROPOSAL_VERSION_CONFLICT") {
      const { latest } = (await readProject(context.storage, id))!;
      const message = `The project's latest version is ${latest}; ` +
        "an import goes only into an empty project";
      throw new WorkerError(409, "PROJECT_NOT_EMPTY", message);
    }
    throw error;
  }
}

/** The written version, and whether it exports to exactly the imported text. */
async function answered(
  context: ProposalContext,
  id: string,
  version: Version,
  text: string,
): Promise<object> {
  const matches = await storedMarkdown(context, id, version.n) === text;
  return { version, matches };
}

function badPart(): WorkerError {
  const message = `A part is 1–${limits.partBytes} bytes of UTF-8 ` +
    "that end with a newline";
  return new WorkerError(422, "IMPORT_PART_INVALID", message);
}

/** Stages the body as part `part` of `of` of an import in parts. */
export async function partRoute(
  context: ProposalContext,
  request: Request,
  id: string,
  part: number,
  of: number,
): Promise<object> {
  const text = await readText(request, limits.partBytes, badPart);
  // An empty body ends with no newline either.
  if (!text.endsWith("\n")) {
    throw badPart();
  }
  return intoEmpty(context, id, () => stagePart(context, id, part, of, text));
}

export async function importRoute(
  context: ProposalContext,
  request: Request,
  id: string,
): Promise<object> {
  const query = new URL(request.url).searchParams;
  const check = query.get("check") === "1";
  const staged = query.get("staged");
  if (staged !== null) {
    if (check || !/^[0-9a-f]{64}$/.test(staged)) {
      const message = "The field staged is a SHA-256 in hex and goes without check";
      throw new WorkerError(400, "ARGUMENT_INVALID", message);
    }
    return intoEmpty(context, id, async () => {
      const { version, text } = await importStaged(context, id, staged);
      return answered(context, id, version, text);
    });
  }
  const text = await readText(request, limits.exportBytes,
    (reason) => invalid([reason]));
  return intoEmpty(context, id, async () => {
    if (check) {
      return checkImport(context, id, 0, text);
    }
    return answered(context, id, await importMarkdown(context, id, 0, text), text);
  });
}
