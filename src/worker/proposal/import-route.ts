// `POST /installations/{id}/projects/{project id}/import`: imports the markdown in the
// body into an empty project as its first version, keeping every id (Proposal R14.12).
// With `?check=1` it only answers what the import would write.
import { WorkerError } from "../http.ts";
import {
  checkImport,
  importMarkdown,
  type ProposalContext,
  storedMarkdown,
} from "./index.ts";
import { limits } from "./model.ts";
import { readProject } from "./store.ts";

function refused(reason: string): WorkerError {
  const message = "The Proposal was not written";
  return new WorkerError(422, "PROPOSAL_INVALID", message, { reasons: [reason] });
}

/** The body as text, read no further than past the size limit. */
async function readMarkdown(request: Request): Promise<string> {
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  for await (const chunk of request.body ?? []) {
    size += chunk.byteLength;
    if (size > limits.exportBytes) {
      throw refused(`the file is larger than the ${limits.exportBytes} byte limit`);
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

export async function importRoute(
  context: ProposalContext,
  request: Request,
  id: string,
): Promise<object> {
  const text = await readMarkdown(request);
  try {
    if (new URL(request.url).searchParams.get("check") === "1") {
      return await checkImport(context, id, 0, text);
    }
    const version = await importMarkdown(context, id, 0, text);
    const matches = await storedMarkdown(context, id, version.n) === text;
    return { version, matches };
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
