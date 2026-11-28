import type { Repo } from "./repo.ts";

/** Every workflow Nibfin installs has a name starting with this prefix. */
export const nibfinWorkflowPrefix = "Nibfin ·";

/** True for a workflow (or workflow run) name that belongs to Nibfin itself. */
export function isNibfinWorkflow(name: string | null | undefined): boolean {
  return typeof name === "string" && name.startsWith(nibfinWorkflowPrefix);
}

/**
 * The run name of an Issue's stage or route run (#674):
 * `Nibfin · <owner>/<repo>#<n> · <stage>`.
 */
export function nibfinRunTitle(repo: Repo, issue: number, stage: string): string {
  return `${nibfinWorkflowPrefix} ${repo.owner}/${repo.repo}#${issue} · ${stage}`;
}

/** The stages whose shared-runner runs name an Issue in their title. */
export const stageRunStages = [
  "route",
  "scope",
  "shape",
  "deliver",
  "review",
  "finish",
  "repair",
] as const;

export type StageRunStage = (typeof stageRunStages)[number];

/** The Issue and stage of a stage or route run of an Issue, read from its title. */
export interface StageRunTitle {
  repo: Repo;
  issue: number;
  stage: StageRunStage;
}

const stageRunPattern = new RegExp(
  `^Nibfin · ([\\w.-]+)/([\\w.-]+)#([1-9][0-9]*) · (${stageRunStages.join("|")})$`,
);

/**
 * Parses a title `nibfinRunTitle` writes for an Issue's stage or route run, strictly:
 * anything else (a run of a commit or branch, `· route after <id>`, the wake, the e2e
 * notify or runner-request runs, a malformed title) is `undefined`.
 */
export function parseStageRunTitle(
  title: string | null | undefined,
): StageRunTitle | undefined {
  const match = typeof title === "string" ? stageRunPattern.exec(title) : null;
  if (match === null) {
    return undefined;
  }
  const [, owner, repo, issue, stage] = match;
  return { repo: { owner, repo }, issue: Number(issue), stage: stage as StageRunStage };
}
