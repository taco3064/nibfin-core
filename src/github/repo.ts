/** A repository on GitHub. */
export interface Repo {
  owner: string;
  repo: string;
}

/** An Issue or pull request, addressed by repository and number. */
export interface IssueRef extends Repo {
  number: number;
}

/** `owner/repo#n`, used in operation names. */
export function formatIssue(issue: IssueRef): string {
  return `${issue.owner}/${issue.repo}#${issue.number}`;
}
