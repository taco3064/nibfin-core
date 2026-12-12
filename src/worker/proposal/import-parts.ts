// An import sent in parts, for a file too large to send in one call (Proposal R14.12).
// Each part is staged (`staging.ts`) and changes nothing in the project; the last one
// answers the preview of the whole file and its SHA-256. Only that hash then imports
// it, whole or not at all. Each call checks the caller's own access (R14.6).
import { WorkerError } from "../http.ts";
import { mayWrite } from "./access.ts";
import {
  against,
  atBase,
  current,
  importCounts,
  imported,
  invalid,
  judged,
  type ProposalContext,
  tooLarge,
  type Version,
  write,
} from "./index.ts";
import { byteLength, limits } from "./model.ts";
import { readStaging, type Staging, stagedText, storePart } from "./staging.ts";
import { locked, sha256Hex } from "./store.ts";

function notStaged(): WorkerError {
  const message = "No import is staged for this project; send part 1";
  return new WorkerError(409, "IMPORT_NOT_STAGED", message);
}

/** The staging that part `part` of `of` from `user` continues. */
function continued(
  staging: Staging | undefined,
  part: number,
  of: number,
  user: number,
): Staging {
  if (staging === undefined) {
    throw notStaged();
  }
  if (staging.by !== user) {
    const message = "Another user is sending this project's import; part 1 replaces it";
    throw new WorkerError(409, "IMPORT_STAGED_BY_ANOTHER", message);
  }
  if (staging.of !== of || staging.parts !== part - 1) {
    const message = `The staging holds ${staging.parts} of ${staging.of} parts, ` +
      `so part ${part} of ${of} does not follow`;
    throw new WorkerError(409, "IMPORT_PART_OUT_OF_ORDER", message, {
      received: staging.parts,
      of: staging.of,
      total_bytes: staging.bytes,
      total_lines: staging.lines,
    });
  }
  return staging;
}

/**
 * Stores `text` as part `part` of `of`. Part 1 starts a staging and replaces an earlier
 * one. The last part also answers what the import of the whole file would write.
 */
export async function stagePart(
  context: ProposalContext,
  id: string,
  part: number,
  of: number,
  text: string,
): Promise<object> {
  const { storage } = context;
  const asked = await against(context, id);
  return locked(storage, async () => {
    const project = await current(storage, id);
    mayWrite(asked.found, project);
    atBase(project, 0);
    const earlier = await readStaging(storage, id);
    const before = part === 1
      ? undefined
      : continued(earlier, part, of, asked.user.id);
    const bytes = byteLength(text);
    const lines = text.split("\n").length - 1;
    const record: Staging = {
      of,
      by: asked.user.id,
      parts: part,
      bytes: (before?.bytes ?? 0) + bytes,
      lines: (before?.lines ?? 0) + lines,
    };
    if (record.bytes > limits.exportBytes) {
      throw invalid([tooLarge]);
    }
    await storePart(storage, id, text, record, earlier);
    const held = {
      part,
      of,
      bytes,
      lines,
      total_bytes: record.bytes,
      total_lines: record.lines,
    };
    if (part < of) {
      return held;
    }
    const whole = await stagedText(storage, id, record);
    const sha256 = await sha256Hex(whole);
    try {
      const checked = await judged(storage, id, asked, 0, imported(whole));
      return { ...held, ...importCounts(checked), sha256 };
    } catch (error) {
      if (error instanceof WorkerError && error.code === "PROPOSAL_INVALID") {
        const { status, code, message, details } = error;
        const more = { ...details, ...held, sha256 };
        throw new WorkerError(status, code, message, more);
      }
      throw error;
    }
  });
}

/**
 * Imports the staged file that has this SHA-256 as version 1, and also answers its
 * text. Writing the version deletes the staging in the same batch.
 */
export async function importStaged(
  context: ProposalContext,
  id: string,
  sha256: string,
): Promise<{ version: Version; text: string }> {
  let text = "";
  const version = await write(context, id, 0, async (latest) => {
    const staging = await readStaging(context.storage, id);
    if (staging === undefined) {
      throw notStaged();
    }
    if (staging.parts === staging.of) {
      text = await stagedText(context.storage, id, staging);
    }
    if (staging.parts < staging.of || await sha256Hex(text) !== sha256) {
      const message = "The staged file is not the one with this SHA-256";
      throw new WorkerError(409, "IMPORT_STAGING_CHANGED", message);
    }
    return imported(text)(latest);
  });
  return { version, text };
}
