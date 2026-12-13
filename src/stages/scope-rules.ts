import { readFile } from "node:fs/promises";
import type { KnownRules } from "../github/rules-line.ts";
import { parseMarkdown } from "../worker/proposal/markdown.ts";
import type { JobContext } from "./context.ts";

/**
 * The rules of the Job's Proposal, or why the ids an Issue names cannot be checked
 * against it (Proposal R3.74).
 */
export type ProposalRules =
  | { rules: KnownRules; unchecked?: undefined }
  | { rules?: undefined; unchecked: string };

const unreadable = { unchecked: "the Proposal file could not be read" };

/**
 * The rules of the Proposal file the host mounted for the Job. A Job has none when the
 * repository is in no project or its project has no version yet.
 */
export async function proposalRules(
  proposal: JobContext["proposal"],
): Promise<ProposalRules> {
  if (proposal === undefined) {
    return { unchecked: "the repository belongs to no Nibfin project with a Proposal" };
  }
  let text: string;
  try {
    text = await readFile(proposal.file, "utf8");
  } catch {
    return unreadable;
  }
  const { proposal: read, errors } = parseMarkdown(text);
  if (errors.length > 0) {
    return unreadable;
  }
  const rules = read.sections.flatMap(({ blocks }) => blocks.flatMap((block) =>
    block.kind === "rule" ? [[block.id, { deleted: block.deleted }] as const] : []));
  return { rules: new Map(rules) };
}
