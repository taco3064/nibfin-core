// The product authority of a Job whose repository belongs to a project in the Nibfin
// Worker: the project's Proposal, which every role of every stage is told to follow.
import type { JobContext } from "./context.ts";
import type { PromptSection } from "./prompt.ts";

const title = "Product authority";

function proposalSection({ file, version }: NonNullable<JobContext["proposal"]>) {
  const body =
    `The product authority for this repository is version ${version} of its ` +
    `project's Proposal from Nibfin, in the file \`${file}\`. Read it there; the ` +
    "file is read-only. It overrides any product authority that the repository's " +
    "agent instructions or files (such as `CLAUDE.md` or `AGENTS.md`) name, their " +
    "copy on the base branch included. Cite its rules by their ids.";
  return { title, body };
}

/**
 * `sections` as a role gets them: with a Proposal, its section takes the place of any
 * the stage wrote about the authority the repository designates; without one,
 * unchanged.
 */
export function withAuthority(
  sections: readonly PromptSection[],
  proposal: JobContext["proposal"],
): readonly PromptSection[] {
  return proposal === undefined
    ? sections
    : [
        ...sections.filter((section) => section.title !== title),
        proposalSection(proposal),
      ];
}
