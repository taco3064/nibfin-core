// The repository settings `init` makes true for an admin: pull requests created by
// collaborators only (R4.14), head branches kept after a merge, and rebase as the only
// merge method (R5.67). GitHub has no API for who may create Issues, so that one is
// told to the user (R4.15).
import type { Step } from "./init.ts";

const collaborators = "collaborators_only";
const unreported = "not reported by GitHub";

export const settingIds = {
  policy: "setting:pull_request_creation_policy",
  deleteOnMerge: "setting:delete_branch_on_merge",
  merges: "setting:merge_method",
};

/** The setting only the user can make, in the web UI. */
export const issuesManual =
  "Issues → Creation allowed by: Collaborators only (GitHub has no API for it)";

export const settingsUrl = (repo: string) => `https://github.com/${repo}/settings`;

/** What a repository answers of these settings. */
export interface RepositorySettings {
  prPolicy?: string;
  /** Whether head branches are deleted after a merge; undefined when not reported. */
  deleteOnMerge?: boolean;
  /** The allowed merge methods; one GitHub does not report is undefined. */
  merges: { merge?: boolean; squash?: boolean; rebase?: boolean };
  visibility: string;
}

const flag = (value: unknown) => (typeof value === "boolean" ? value : undefined);

/** The settings in the answer of `GET /repos/{owner}/{repo}`. */
export function settingsOf(data: Record<string, unknown>): RepositorySettings {
  const { pull_request_creation_policy: policy, visibility } = data;
  return {
    prPolicy: typeof policy === "string" ? policy : undefined,
    deleteOnMerge: flag(data.delete_branch_on_merge),
    merges: {
      merge: flag(data.allow_merge_commit),
      squash: flag(data.allow_squash_merge),
      rebase: flag(data.allow_rebase_merge),
    },
    visibility: typeof visibility === "string" && visibility !== ""
      ? visibility
      : data.private === true ? "private" : "public",
  };
}

/** The merge methods GitHub reports as allowed. */
export const allowedMerges = ({ merges }: RepositorySettings) =>
  (["merge", "squash", "rebase"] as const).filter((method) => merges[method] === true);

function mergeMethods(settings: RepositorySettings): string {
  const { merge, squash, rebase } = settings.merges;
  if (merge === undefined || squash === undefined || rebase === undefined) {
    return unreported;
  }
  return allowedMerges(settings).join(", ") || "none";
}

const rebaseOnlyOf = ({ merges }: RepositorySettings) =>
  merges.rebase === true && merges.squash === false && merges.merge === false;

/**
 * The fields one `PATCH` of the repository sends: all the settings' targets when any
 * of them differs, so a field the read wrongly reports as holding is still written;
 * empty when all hold.
 */
export function settingChanges(settings: RepositorySettings): Record<string, unknown> {
  const holds = settings.prPolicy === collaborators &&
    settings.deleteOnMerge === false && rebaseOnlyOf(settings);
  return holds
    ? {}
    : {
        pull_request_creation_policy: collaborators,
        delete_branch_on_merge: false,
        allow_rebase_merge: true,
        allow_squash_merge: false,
        allow_merge_commit: false,
      };
}

/**
 * The settings an answer of GitHub reports off target, worded as a read-back failure.
 * A field the answer does not report gives no problem.
 */
export function unappliedSettings(answer: RepositorySettings): string[] {
  const problems: string[] = [];
  const { prPolicy, deleteOnMerge } = answer;
  if (prPolicy !== undefined && prPolicy !== collaborators) {
    problems.push(`pull_request_creation_policy is ${prPolicy}`);
  }
  if (deleteOnMerge === true) {
    problems.push("delete_branch_on_merge is true");
  }
  const methods = mergeMethods(answer);
  if (methods !== unreported && !rebaseOnlyOf(answer)) {
    problems.push(`merge methods are ${methods}, want rebase only`);
  }
  return problems;
}

export function settingSteps(settings: RepositorySettings): Step[] {
  const { prPolicy, deleteOnMerge } = settings;
  const keepPolicy = prPolicy === collaborators;
  const keepDelete = deleteOnMerge === false;
  const keepMerges = rebaseOnlyOf(settings);
  const methods = mergeMethods(settings);
  const from = prPolicy === undefined ? unreported : `from ${prPolicy}`;
  return [
    {
      id: settingIds.policy,
      action: "set pull requests",
      target: collaborators,
      detail: keepPolicy ? `already ${collaborators}` : from,
      current: prPolicy ?? unreported,
      next: collaborators,
      noChange: keepPolicy,
    },
    {
      id: settingIds.deleteOnMerge,
      action: "set delete head branches",
      target: "false",
      detail: keepDelete
        ? "already false"
        : deleteOnMerge === undefined ? unreported : "from true",
      current: deleteOnMerge === undefined ? unreported : String(deleteOnMerge),
      next: "false",
      noChange: keepDelete,
    },
    {
      id: settingIds.merges,
      action: "allow merge methods",
      target: "rebase only",
      detail: keepMerges ? "already rebase only" : `from ${methods}`,
      current: methods,
      next: "rebase",
      noChange: keepMerges,
    },
  ];
}

/** What a setting step that still changes something reads back as. */
export function settingProblem({ id, current }: Step): string {
  if (id === settingIds.policy) {
    return current === unreported
      ? "GitHub does not report pull_request_creation_policy"
      : `pull_request_creation_policy is ${current}`;
  }
  if (id === settingIds.deleteOnMerge) {
    return current === unreported
      ? "GitHub does not report delete_branch_on_merge"
      : "delete_branch_on_merge is true";
  }
  return `merge methods are ${current}, want rebase only`;
}
